import { RUNTIME_ERROR_CODES, RuntimeProtocolError, type JsonValue } from "@pico/protocol";
import {
  createCliSessionId,
  listCliSessionCatalogEntries,
  removeCliSessionFile,
} from "@pico/storage/session-resolver";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import type { SqliteRuntimeEventStore } from "@pico/storage/sqlite/sqlite-runtime-event-store";
import type { SqliteAgentGraphControlStore } from "@pico/storage/sqlite/agent-graph-control-store";
import type { SqliteSessionWorkbarRepository } from "@pico/storage";
import { sessionMemoryLane } from "@pico/runtime/atomic-memory/session-lane";
import { memorySessionKey } from "@pico/core/atomic-memory-runtime-contracts";
import { readConfiguredSubagentAdmission } from "@pico/runtime/configured-subagent-session";
import { globalSessionManager, Session } from "./session.js";
import { createEngineRuntimePort } from "./engine-runtime-port-adapter.js";
import { createSessionForkRuntimePort } from "./session-fork-runtime-port-adapter.js";
import { SessionForkService } from "./session-fork-service.js";
import { globalSessionPermissionGrants } from "./session-permissions.js";
import { globalDurableClientCapabilityGrants } from "./client-capability-grants.js";
import { setSessionTitle, type SessionSettings } from "./config/session-settings.js";
import {
  DesktopWorkbarTerminalService,
  isRemoteTerminalContext,
  type TerminalClientContext,
} from "./desktop-workbar-terminal-service.js";
import type { SideChatAuthority } from "./side-chat-authority.js";
import type { DesktopConversationStateStoreLike } from "./desktop-conversation-state.js";
import type { BrowserAgentCommandBroker } from "./browser-agent-command-broker.js";
import type { ClientCapabilityCommandBroker } from "./client-capability-command-broker.js";
import { requireText } from "./desktop-protocol-values.js";
import { sessionPayload } from "./desktop-session-payload.js";

/**
 * Narrow dependencies of the Session catalog domain. Reads/writes own the
 * catalog projection and destructive cleanup; trust, model runtime discovery,
 * notification delivery and terminal attachment stay with the host.
 */
export interface DesktopSessionCatalogContext {
  readonly picoHome: string;
  readonly now: () => number;
  readonly createSessionId: () => string;
  readonly resolveWorkspaceTopLevel: (workspacePath: string) => Promise<string>;
  readonly requireSession: (workspacePath: string, sessionId: string) => Promise<JsonValue>;
  readonly requireIdleTrustedSession: (
    workspacePath: string,
    sessionId: string,
    operation: string,
  ) => Promise<string>;
  readonly withSession: <Result>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<Result>,
  ) => Promise<Result>;
  readonly withWorkspaceSessionStore: <Result>(
    workspacePath: string,
    write: (store: SqliteRuntimeEventStore) => Result | Promise<Result>,
  ) => Promise<Result>;
  readonly initializeSessionSettings: (
    workspacePath: string,
    session: Session,
    modelRouteId?: string,
  ) => Promise<SessionSettings>;
  readonly getSessionSettings: (
    workspacePath: string,
    session: Session,
  ) => Promise<SessionSettings>;
  readonly getForkSourceSettings: (
    workspacePath: string,
    session: Session,
  ) => Promise<SessionSettings>;
  readonly agentGraphStore: (workspacePath: string) => SqliteAgentGraphControlStore;
  readonly sideChatAuthority: (
    workspacePath: string,
    context?: TerminalClientContext,
  ) => SideChatAuthority;
  readonly terminalService: DesktopWorkbarTerminalService;
  readonly workbarRepository: (workspacePath: string) => SqliteSessionWorkbarRepository;
  readonly conversationStateStore: DesktopConversationStateStoreLike;
  readonly browserAgentBroker: Pick<BrowserAgentCommandBroker, "invalidateSession">;
  readonly clientCapabilityBroker: Pick<ClientCapabilityCommandBroker, "invalidateSession">;
  readonly retireAgentGraphRootSession?: (
    workspacePath: string,
    rootSessionId: string,
    reason: string,
  ) => Promise<boolean>;
  readonly publishSession: (session: JsonValue) => void;
  readonly publishTranscriptUpdate: (workspacePath: string, sessionId: string) => void;
  readonly revokeWindowsTaskNetwork: (sessionId: string) => Promise<void>;
}

/**
 * Desktop Session catalog methods: list/get/create, archive/pin, destructive
 * delete, rename and fork. Each mutation publishes through the host sink.
 */
export class DesktopSessionCatalogService {
  constructor(private readonly context: DesktopSessionCatalogContext) {}

  async listSessions(
    workspacePath: string,
    includeArchived = false,
    context?: TerminalClientContext,
  ): Promise<JsonValue> {
    const canonical = await this.context.resolveWorkspaceTopLevel(workspacePath);
    const sideChats = this.context.sideChatAuthority(canonical, context);
    if (!isRemoteTerminalContext(context)) await sideChats.recover();
    const hiddenSessionIds = new Set(sideChats.list().map((lease) => lease.targetSessionId));
    for (const childSessionId of this.context.agentGraphStore(canonical).listOperatorSessionIds()) {
      hiddenSessionIds.add(childSessionId);
    }
    // 归档/置顶已并入 sessions 表(catalog 投影行),desktop session-state.json 退役。
    const entries = await listCliSessionCatalogEntries(canonical, {
      picoHome: this.context.picoHome,
    });
    await this.context.withWorkspaceSessionStore(canonical, async (store) => {
      for (const entry of entries) {
        if (await readConfiguredSubagentAdmission(store, entry.summary.id))
          hiddenSessionIds.add(entry.summary.id);
      }
    });
    const sessions = entries
      .filter(
        (entry) =>
          !hiddenSessionIds.has(entry.summary.id) && (includeArchived || !entry.isArchived),
      )
      .map((entry) => sessionPayload(entry));
    return { sessions };
  }

  async getSession(workspacePath: string, sessionId: string): Promise<JsonValue> {
    const canonical = await this.context.resolveWorkspaceTopLevel(workspacePath);
    return { session: await this.context.requireSession(canonical, sessionId) };
  }

  async createSession(
    workspacePath: string,
    title?: string,
    sessionId = createCliSessionId(),
    modelRouteId?: string,
  ): Promise<JsonValue> {
    const canonical = await this.context.resolveWorkspaceTopLevel(workspacePath);
    const session = new Session(sessionId, canonical, {
      persistence: true,
      picoHome: this.context.picoHome,
      runtimePort: createEngineRuntimePort(),
    });
    try {
      await session.recover();
      const settings = await this.context.initializeSessionSettings(
        canonical,
        session,
        modelRouteId,
      );
      if (title !== undefined) {
        const result = setSessionTitle(settings, requireText(title, "title"));
        if (!result.ok) {
          throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, result.message);
        }
      }
      // recover() 已初始化 durable manifest；Usage 只由 model.call.settled 持久化。
      await session.flushPersistence();
    } finally {
      await session.close();
    }
    const created = await this.context.requireSession(canonical, sessionId);
    this.context.publishSession(created);
    return { session: created };
  }

  async setSessionArchived(
    workspacePath: string,
    sessionId: string,
    archived: boolean,
  ): Promise<JsonValue> {
    const canonical = await this.context.resolveWorkspaceTopLevel(workspacePath);
    await this.context.requireSession(canonical, sessionId);
    await sessionMemoryLane.run(
      this.memoryLaneKey(canonical, sessionId),
      "foreground",
      async () => {
        if (archived) await this.context.revokeWindowsTaskNetwork(sessionId);
        await this.context.withWorkspaceSessionStore(canonical, (store) =>
          store.setSessionArchived(sessionId, archived, this.context.now),
        );
      },
    );
    if (archived) {
      this.context.browserAgentBroker.invalidateSession(sessionId, "浏览器 Session 已归档");
      this.context.clientCapabilityBroker.invalidateSession(
        sessionId,
        "Desktop 能力 Session 已归档",
      );
      await revokeDurableSessionGrants(sessionId, canonical, this.context.picoHome);
    }
    const session = await this.context.requireSession(canonical, sessionId);
    this.context.publishSession(session);
    return { session };
  }

  async setSessionPinned(
    workspacePath: string,
    sessionId: string,
    pinned: boolean,
  ): Promise<JsonValue> {
    const canonical = await this.context.resolveWorkspaceTopLevel(workspacePath);
    await this.context.requireSession(canonical, sessionId);
    await this.context.withWorkspaceSessionStore(canonical, (store) =>
      store.setSessionPinned(sessionId, pinned, this.context.now),
    );
    const session = await this.context.requireSession(canonical, sessionId);
    this.context.publishSession(session);
    return { session };
  }

  async deleteSession(
    workspacePath: string,
    sessionId: string,
    context?: TerminalClientContext,
  ): Promise<JsonValue> {
    const canonical = await this.context.requireIdleTrustedSession(
      workspacePath,
      sessionId,
      "删除",
    );
    const sideChats = this.context.sideChatAuthority(canonical, context);
    // Recovery can remove unrelated stale side conversations. Remote requests cannot trigger it.
    if (!isRemoteTerminalContext(context)) await sideChats.recover();
    const leases = sideChats.list();
    const targets = new Set([sessionId]);
    for (const target of targets) {
      for (const lease of leases) {
        if (lease.sourceSessionId === target) targets.add(lease.targetSessionId);
      }
    }
    return this.context.terminalService.withSessionCleanup(
      canonical,
      [...targets],
      context,
      async () => {
        await this.context.revokeWindowsTaskNetwork(sessionId);
        await this.context.retireAgentGraphRootSession?.(
          canonical,
          sessionId,
          "Root Session deleted",
        );
        const childLeases = [...targets]
          .filter((target) => target !== sessionId)
          .reverse()
          .flatMap((target) => leases.filter((lease) => lease.targetSessionId === target));
        for (const lease of childLeases) {
          this.context.browserAgentBroker.invalidateSession(lease.targetSessionId);
          this.context.clientCapabilityBroker.invalidateSession(lease.targetSessionId);
          await sideChats.cleanup(lease.targetSessionId);
        }
        if (leases.some((lease) => lease.targetSessionId === sessionId)) {
          this.context.browserAgentBroker.invalidateSession(sessionId);
          this.context.clientCapabilityBroker.invalidateSession(sessionId);
          await sideChats.cleanup(sessionId);
          return { sessionId, deleted: true };
        }
        this.context.browserAgentBroker.invalidateSession(sessionId);
        this.context.clientCapabilityBroker.invalidateSession(sessionId);
        await revokeDurableSessionGrants(sessionId, canonical, this.context.picoHome);
        await this.context.terminalService.stopSession(
          { workspacePath: canonical, sessionId },
          context,
        );
        await sessionMemoryLane.run(
          this.memoryLaneKey(canonical, sessionId),
          "foreground",
          async () => {
            const managed = globalSessionManager.delete(sessionId, canonical, {
              picoHome: this.context.picoHome,
            });
            await managed?.close();
            await Promise.all([
              removeCliSessionFile(canonical, sessionId, { picoHome: this.context.picoHome }),
              this.context.conversationStateStore.clearQueued(canonical, sessionId),
            ]);
            this.context.workbarRepository(canonical).purgeOrphanArtifactBlobs();
          },
        );
        return {
          sessionId,
          deleted: true,
          ...(childLeases.length > 0
            ? { closedSessionIds: childLeases.map((lease) => lease.targetSessionId) }
            : {}),
        };
      },
    );
  }

  async renameSession(workspacePath: string, sessionId: string, title: string): Promise<JsonValue> {
    const canonical = await this.context.requireIdleTrustedSession(
      workspacePath,
      sessionId,
      "重命名",
    );
    const normalizedTitle = requireText(title, "title");
    await this.context.withSession(canonical, sessionId, async (session) => {
      const settings = await this.context.getSessionSettings(canonical, session);
      const result = setSessionTitle(settings, normalizedTitle);
      if (!result.ok) {
        throw new RuntimeProtocolError(RUNTIME_ERROR_CODES.INVALID_PARAMS, result.message);
      }
      await session.flushPersistence();
    });
    const session = await this.context.requireSession(canonical, sessionId);
    this.context.publishSession(session);
    return { session };
  }

  async forkSession(workspacePath: string, sessionId: string): Promise<JsonValue> {
    const canonical = await this.context.requireIdleTrustedSession(
      workspacePath,
      sessionId,
      "分叉",
    );
    const sourceLease = await globalSessionManager.getOrCreatePinned(sessionId, canonical, {
      persistence: true,
      picoHome: this.context.picoHome,
      runtimePort: createEngineRuntimePort(),
    });
    const targetSessionId = this.context.createSessionId();
    try {
      await this.context.getForkSourceSettings(canonical, sourceLease.session);
      await sourceLease.session.flushPersistence();
      const forkService = new SessionForkService({
        workDir: canonical,
        picoHome: this.context.picoHome,
        runtimePort: createSessionForkRuntimePort(),
      });
      try {
        await forkService.fork({ sourceSessionId: sessionId, targetSessionId });
      } finally {
        forkService.close();
      }
    } finally {
      sourceLease.release();
    }
    try {
      this.context.workbarRepository(canonical).forkSessionData(sessionId, targetSessionId);
    } catch (error) {
      await removeCliSessionFile(canonical, targetSessionId, {
        picoHome: this.context.picoHome,
      }).catch(() => undefined);
      throw error;
    }
    // Fork creates a new sessionId; the source session's Memory Sources and Facts
    // remain valid (source RuntimeEvents unchanged). The target session starts with
    // no Memory Sources of its own — extraction will create new Sources as the
    // target session accumulates completed turns. No lifecycle Job is needed.
    const session = await this.context.requireSession(canonical, targetSessionId);
    this.context.publishSession(session);
    this.context.publishTranscriptUpdate(canonical, targetSessionId);
    return { session, sourceSessionId: sessionId };
  }

  private memoryLaneKey(workspacePath: string, sessionId: string): string {
    const paths = resolvePicoPaths(workspacePath, { picoHome: this.context.picoHome });
    return `${this.context.picoHome}:${memorySessionKey(paths.workspace.id, sessionId)}`;
  }
}

/** Drop process-local approvals and durable capability grants for one Session. */
export async function revokeDurableSessionGrants(
  sessionId: string,
  workspacePath: string,
  picoHome: string,
): Promise<void> {
  globalSessionPermissionGrants.clear(sessionId, workspacePath, picoHome);
  await globalDurableClientCapabilityGrants.revokeSession(
    sessionId,
    resolvePicoPaths(workspacePath, { picoHome }).workspace.root,
  );
}
