import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type { RuntimeArtifactInputAttachment, RuntimeUserDefaults } from "@pico/protocol";
import type { DesktopBridge } from "../preload/contract.js";
import type { ComposerBehavior } from "./conversation/conversation-types.js";
import { captureFileDraftClear } from "./conversation/useFileDraft.js";
import { clearPersistentDraftIfUnchanged } from "./conversation/usePersistentDraft.js";
import { FileSendPreparation, FileUploadError } from "./file-upload.js";
import {
  PendingSendRepository,
  SESSION_SEND_REPLAY_CAPABILITY,
  type PendingSendEntry,
} from "./pending-send.js";
import { friendlyErrorMessage } from "./runtime-errors.js";
import { stringValue } from "./runtime-projections/projection-values.js";
import type { RuntimePerform, RuntimePorts } from "./runtime-ports.js";
import { parseSwarmCommand } from "./swarm-command.js";
import { workspaceSessionKey } from "./workspace-session.js";

export interface SendMessageInput {
  readonly workspacePath: string;
  readonly sourceKey?: string;
  readonly draftSnapshot?: string;
  readonly sessionId?: string;
  readonly text: string;
  readonly files?: readonly File[];
  readonly initialSettings?: RuntimeUserDefaults;
  readonly behavior?: ComposerBehavior;
  readonly expectedRunId?: string;
  readonly skills?: readonly {
    readonly name: string;
    readonly sourceId?: string;
    readonly sourcePath?: string;
  }[];
  readonly activation?:
    | { readonly kind: "skill"; readonly name: string }
    | { readonly kind: "agent"; readonly name: string; readonly subagentId?: string };
}

export interface SendMessageResult {
  readonly succeeded: boolean;
  readonly workspacePath?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly fileError?: { readonly file: File; readonly message: string };
}

export interface PendingSendActions {
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
  recoverPendingSend?(sourceKey: string): Promise<{
    readonly succeeded: boolean;
    readonly workspacePath?: string;
    readonly sessionId?: string;
  }>;
  abandonPendingSend?(sourceKey: string): void;
}

export interface PendingSendDomainPorts extends RuntimePorts {
  readonly picoHome: string | undefined;
  readonly runtimeCapabilitiesRef: MutableRefObject<Set<string>>;
  readonly workspaceLoadIntentRef: MutableRefObject<string | undefined>;
  readonly perform: RuntimePerform;
  readonly reloadWorkspace: (bridge: DesktopBridge, workspacePath: string) => Promise<void>;
  readonly reloadConversation: (
    bridge: DesktopBridge,
    workspacePath: string,
    sessionId: string,
  ) => Promise<void>;
}

export interface PendingSendDomain {
  readonly pendingSends: readonly PendingSendEntry[];
  readonly pendingSendBusy: readonly string[];
  readonly actions: PendingSendActions;
}

/**
 * Owns the durable pending-send store and file-draft preparation. A send is
 * written to local storage before it reaches the bridge, so this domain keeps
 * its own repository, draft-clear registry, and preparation cache.
 */
export function usePendingSendActions(ports: PendingSendDomainPorts): PendingSendDomain {
  const {
    preview,
    dataRef,
    setData,
    request,
    notify,
    perform,
    reloadWorkspace,
    reloadConversation,
    runtimeCapabilitiesRef,
    workspaceLoadIntentRef,
    picoHome,
  } = ports;
  const [pendingSends, setPendingSends] = useState<readonly PendingSendEntry[]>([]);
  const [pendingSendBusy, setPendingSendBusy] = useState<readonly string[]>([]);
  const fileSendPreparation = useRef(new FileSendPreparation());
  const pendingFileDrafts = useRef(new Map<string, () => void>());
  const pendingSendRepositoryRef = useRef<PendingSendRepository | undefined>(undefined);
  const getPendingSendRepository = useCallback(() => {
    pendingSendRepositoryRef.current ??= new PendingSendRepository(window.localStorage);
    return pendingSendRepositoryRef.current;
  }, []);

  const syncPendingSends = useCallback(() => {
    try {
      const repository = getPendingSendRepository();
      const entries = dataRef.current.picoHome ? repository.list(dataRef.current.picoHome) : [];
      setPendingSends(entries);
      setPendingSendBusy(
        entries
          .filter((entry) => repository.isSending(entry.scope))
          .map((entry) => entry.scope.sourceKey),
      );
    } catch {
      notify("无法读取待确认发送记录。请恢复本地存储后重试；草稿已保留。", "error");
    }
  }, [dataRef, getPendingSendRepository, notify]);

  useEffect(() => {
    if (!preview && picoHome) syncPendingSends();
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith("pico.pending-send:")) syncPendingSends();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [picoHome, preview, syncPendingSends]);

  const actions = useMemo<PendingSendActions>(
    () => ({
      async sendMessage(input) {
        let workspacePath = input.workspacePath;
        if (!workspacePath || (!input.text.trim() && !input.skills?.length && !input.files?.length))
          return { succeeded: false };
        const swarmCommand =
          !input.activation && !input.skills?.length ? parseSwarmCommand(input.text) : undefined;
        let resolvedSessionId = input.sessionId;
        const sourceKey =
          input.sourceKey ??
          (input.sessionId
            ? workspaceSessionKey({ workspacePath, sessionId: input.sessionId })
            : `new:${workspacePath}`);
        let confirmedSend = false;
        let fileError: { readonly file: File; readonly message: string } | undefined;
        let preparationKey: string | undefined;
        const succeeded = await perform("send-message", async (bridge) => {
          if (input.files?.length && (input.activation || input.skills?.length || swarmCommand))
            throw new Error("附件暂不支持技能、Agent 或 Swarm 命令，请先移除附件或改为普通消息。");
          if (input.files?.length && input.behavior === "steer")
            throw new Error("附件需要新回合，请选择排队或停止并替换。");
          if (input.files?.length && preview) throw new Error("预览模式不支持上传附件。");
          if (
            input.skills?.length &&
            !preview &&
            !runtimeCapabilitiesRef.current.has("structured-skills-v1")
          ) {
            throw new Error(
              "当前 Runtime 尚不支持多个技能。请完全退出 Pico 并更新 Runtime 后重试；草稿已保留。",
            );
          }
          if (input.skills?.length && input.activation)
            throw new Error("技能与 Agent 不能在同一条消息中使用。");
          if (input.skills?.length && input.behavior === "steer")
            throw new Error("技能需要新回合，请选择排队或停止并替换。");
          if (preview) {
            confirmedSend = true;
            resolvedSessionId ??= "session-atlas";
            const sessionId = resolvedSessionId;
            if (!sessionId) return;
            const conversationKey = workspaceSessionKey({ workspacePath, sessionId });
            setData((current) => {
              const conversation = current.conversations[conversationKey] ?? {
                workspacePath,
                sessionId,
                items: [],
                queuedCount: 0,
              };
              return {
                ...current,
                conversations: {
                  ...current.conversations,
                  [conversationKey]: {
                    ...conversation,
                    items: [
                      ...conversation.items,
                      {
                        id: `preview-user-${Date.now()}`,
                        kind: "userMessage" as const,
                        text: input.text.trim(),
                        at: Date.now(),
                      },
                    ],
                  },
                },
              };
            });
            return;
          }
          const currentPicoHome = dataRef.current.picoHome;
          if (!currentPicoHome) throw new Error("尚未确认 Pico 存储位置，请等待连接恢复后发送。");
          if (getPendingSendRepository().get({ picoHome: currentPicoHome, sourceKey }))
            throw new Error("这份草稿有待确认的发送，请先恢复发送结果或放弃恢复。");
          preparationKey = JSON.stringify([currentPicoHome, sourceKey]);
          let attachments: readonly RuntimeArtifactInputAttachment[] = [];
          if (input.files?.length || fileSendPreparation.current.session(preparationKey)) {
            try {
              const prepared = await fileSendPreparation.current.prepare(
                (method, params) => request(bridge, method, params),
                preparationKey,
                {
                  workspacePath,
                  ...(input.sessionId ? { sessionId: input.sessionId } : {}),
                  ...(input.initialSettings ? { initialSettings: input.initialSettings } : {}),
                  files: input.files ?? [],
                },
              );
              resolvedSessionId = prepared.ref.sessionId;
              workspacePath = prepared.ref.workspacePath;
              attachments = prepared.attachments;
            } catch (cause) {
              resolvedSessionId ??= fileSendPreparation.current.session(preparationKey)?.sessionId;
              if (cause instanceof FileUploadError)
                fileError = { file: cause.file, message: cause.message };
              throw cause;
            }
          }
          if (input.files?.length)
            pendingFileDrafts.current.set(
              preparationKey,
              captureFileDraftClear(sourceKey, input.files),
            );
          const pending = await getPendingSendRepository().send(
            { picoHome: currentPicoHome, sourceKey },
            {
              workspacePath,
              ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
              input:
                input.activation?.kind === "skill"
                  ? { kind: "skill", name: input.activation.name, args: input.text.trim() }
                  : input.activation?.kind === "agent"
                    ? {
                        kind: "agent",
                        name: input.activation.name,
                        task: input.text.trim(),
                        ...(input.activation.subagentId
                          ? { subagentId: input.activation.subagentId }
                          : {}),
                      }
                    : swarmCommand?.kind === "run_once"
                      ? {
                          kind: "text",
                          text: swarmCommand.task,
                          orchestrationMode: "swarm",
                        }
                      : {
                          kind: "text",
                          text: input.text.trim(),
                          ...(attachments.length ? { attachments } : {}),
                          ...(input.skills?.length ? { skills: input.skills } : {}),
                        },
              ...(!resolvedSessionId && input.initialSettings
                ? { initialSettings: input.initialSettings }
                : {}),
              behavior: input.behavior ?? "auto",
              ...(input.expectedRunId ? { expectedRunId: input.expectedRunId } : {}),
              idempotencyKey: crypto.randomUUID(),
            },
            input.draftSnapshot ?? input.text,
            (params) => request(bridge, "session.send", params),
            syncPendingSends,
          );
          if (!pending.confirmed) return;
          confirmedSend = true;
          if (preparationKey) {
            fileSendPreparation.current.complete(preparationKey);
            pendingFileDrafts.current.get(preparationKey)?.();
            pendingFileDrafts.current.delete(preparationKey);
          }
          clearPersistentDraftIfUnchanged(sourceKey, pending.record.draftSnapshot);
          const session = pending.value.session;
          resolvedSessionId = stringValue(session.sessionId, input.sessionId);
          // Admission succeeded. Inspection may wait behind the active run; it must
          // neither delay clearing the sent draft nor turn a refresh error into a
          // failed send that the user might submit again.
          void (async () => {
            if (
              dataRef.current.workspacePath !== workspacePath ||
              workspaceLoadIntentRef.current !== workspacePath
            )
              return;
            await Promise.all([
              resolvedSessionId
                ? reloadConversation(bridge, workspacePath, resolvedSessionId)
                : undefined,
              reloadWorkspace(bridge, workspacePath),
            ]);
          })().catch((cause) =>
            notify(`发送已确认，但原会话暂时不可用：${friendlyErrorMessage(cause)}`, "error"),
          );
        });
        return {
          succeeded: succeeded && confirmedSend,
          ...(succeeded && confirmedSend ? { workspacePath } : {}),
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          ...(fileError ? { fileError } : {}),
        };
      },
      async recoverPendingSend(sourceKey) {
        let recovered: { workspacePath: string; sessionId: string } | undefined;
        const succeeded = await perform("recover-send", async (bridge) => {
          const currentPicoHome = dataRef.current.picoHome;
          if (!currentPicoHome) throw new Error("尚未确认 Pico 存储位置，请等待连接恢复。");
          const pending = await getPendingSendRepository().recover(
            { picoHome: currentPicoHome, sourceKey },
            runtimeCapabilitiesRef.current.has(SESSION_SEND_REPLAY_CAPABILITY),
            (params) => request(bridge, "session.send", params),
            syncPendingSends,
          );
          if (!pending.confirmed) return;
          clearPersistentDraftIfUnchanged(sourceKey, pending.record.draftSnapshot);
          const sessionId = pending.value.session.sessionId;
          const workspacePath = pending.record.params.workspacePath;
          const preparationKey = JSON.stringify([currentPicoHome, sourceKey]);
          fileSendPreparation.current.complete(preparationKey);
          pendingFileDrafts.current.get(preparationKey)?.();
          pendingFileDrafts.current.delete(preparationKey);
          recovered = { workspacePath, sessionId };
          notify("发送结果已确认。");
          void (async () => {
            if (
              dataRef.current.workspacePath !== workspacePath ||
              workspaceLoadIntentRef.current !== workspacePath
            )
              return;
            await reloadWorkspace(bridge, workspacePath);
            if (
              dataRef.current.workspacePath !== workspacePath ||
              workspaceLoadIntentRef.current !== workspacePath
            )
              return;
            await reloadConversation(bridge, workspacePath, sessionId);
          })().catch((cause) => {
            notify(`发送已确认，但原会话暂时不可用：${friendlyErrorMessage(cause)}`, "error");
          });
        });
        return { succeeded: succeeded && Boolean(recovered), ...recovered };
      },
      abandonPendingSend(sourceKey) {
        const currentPicoHome = dataRef.current.picoHome;
        if (!currentPicoHome) return;
        try {
          getPendingSendRepository().abandon({ picoHome: currentPicoHome, sourceKey });
          syncPendingSends();
          notify("已放弃恢复，文字草稿已保留。原请求可能已经执行，Host 上的执行不会被取消。");
        } catch (cause) {
          notify(friendlyErrorMessage(cause), "error");
        }
      },
    }),
    [
      dataRef,
      getPendingSendRepository,
      notify,
      perform,
      preview,
      reloadConversation,
      reloadWorkspace,
      request,
      runtimeCapabilitiesRef,
      setData,
      syncPendingSends,
      workspaceLoadIntentRef,
    ],
  );

  return { pendingSends, pendingSendBusy, actions };
}
