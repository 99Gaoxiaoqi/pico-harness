import { RUNTIME_ERROR_CODES, RuntimeProtocolError, type JsonValue } from "@pico/protocol";
import type { EffectiveModelRuntime } from "./provider/effective-model-runtime.js";
import type { SessionSettings } from "./config/session-settings.js";
import type { Session } from "./session.js";
import type { PluginRuntimeSnapshotRegistry } from "./plugins/plugin-runtime-snapshot-registry.js";
import { PluginCapabilityActivationScope } from "./plugins/plugin-capability.js";
import { activatePluginProviderCapabilities } from "./plugins/plugin-provider-activation.js";
import { CostTracker } from "./cost-tracker.js";
import { requestContextForProvider } from "./runtime-assembly.js";
import { createProvider } from "./provider/factory.js";
import { logger } from "./logger.js";
import { RuntimeRun } from "./product-runtime-run.js";
import { resolveProviderProfile } from "@pico/runtime";
import { createContextBudget } from "@pico/runtime/context-budget";
import { FullCompactor } from "@pico/runtime/full-compactor";
import { recordRuntimeCompactionCheckpoint } from "@pico/runtime/runtime-compaction-checkpoint";
import { SqliteRuntimeControlStore } from "@pico/storage/sqlite/sqlite-runtime-control-store";
import { resolvePicoPaths } from "@pico/storage/pico-paths";

/**
 * 手动压缩只依赖空闲 Session 租约、模型路由与插件能力激活；运行结束后的
 * Session/transcript 通知由 service 回调发出。
 */
export interface DesktopCompactionContext {
  readonly requireIdleTrustedSession: (
    workspacePath: string,
    sessionId: string,
    action: string,
  ) => Promise<string>;
  readonly withSession: <T>(
    workspacePath: string,
    sessionId: string,
    operation: (session: Session) => Promise<T>,
  ) => Promise<T>;
  readonly getSessionSettings: (
    workspacePath: string,
    session: Session,
  ) => Promise<SessionSettings>;
  readonly loadSessionModelRuntime: (
    workspacePath: string,
    preferredModelRouteId?: string,
  ) => Promise<EffectiveModelRuntime>;
  readonly pluginRuntimeSnapshotRegistry: PluginRuntimeSnapshotRegistry;
  readonly providerFactory: typeof createProvider;
  readonly picoHome: string;
  readonly now: () => number;
  readonly requireSession: (workspacePath: string, sessionId: string) => Promise<JsonValue>;
  readonly publishSession: (session: JsonValue) => void;
  readonly publishTranscriptUpdate: (
    workspacePath: string,
    sessionId: string,
    mode: "truncate",
  ) => void;
}

export class DesktopCompactionService {
  constructor(private readonly context: DesktopCompactionContext) {}

  async compactSession(workspacePath: string, sessionId: string): Promise<JsonValue> {
    const canonical = await this.context.requireIdleTrustedSession(
      workspacePath,
      sessionId,
      "压缩",
    );
    const result = await this.context.withSession(canonical, sessionId, async (session) => {
      const settings = await this.context.getSessionSettings(canonical, session);
      const effective = await this.context.loadSessionModelRuntime(
        canonical,
        settings.modelRouteId,
      );
      const active = effective.router.providerConfig(settings.modelRouteId);
      active.config.sessionId = session.id;
      const pluginSnapshot = await this.context.pluginRuntimeSnapshotRegistry.get(canonical);
      const pluginActivationScope = new PluginCapabilityActivationScope();
      let ledger: SqliteRuntimeControlStore | undefined;
      let compactResult:
        | { readonly beforeMessageCount: number; readonly afterMessageCount: number }
        | undefined;
      let operationError: unknown;
      try {
        const rawProvider = activatePluginProviderCapabilities(
          pluginSnapshot,
          this.context.pluginRuntimeSnapshotRegistry.capabilityRegistry,
          this.context.providerFactory(active.provider, active.config),
          pluginActivationScope,
        );
        ledger = new SqliteRuntimeControlStore({
          storageRoot: resolvePicoPaths(canonical, { picoHome: this.context.picoHome }).workspace
            .root,
          now: this.context.now,
        });
        const runtimeCapability = session.runtimeEventCapability;
        if (!runtimeCapability) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "当前会话没有 durable RuntimeEvent store，无法压缩",
          );
        }
        await RuntimeRun.reconcileIncompleteRuns({
          capability: runtimeCapability,
        });
        await RuntimeRun.repairSessionProjection(session, {
          capability: runtimeCapability,
        });
        const provider = new CostTracker(
          rawProvider,
          {
            provider: active.provider,
            model: active.config.model,
            baseUrl: active.config.baseURL,
          },
          session,
          {
            ledger,
            contextFacts: requestContextForProvider(active.provider, active.config),
            context: {
              purpose: "compaction",
              sessionId: session.id,
              conversationId: session.conversationId,
            },
          },
        );
        const profile = resolveProviderProfile(active.provider, active.config.model);
        const budget = createContextBudget(profile);
        const runtimeRun = await RuntimeRun.start({
          capability: runtimeCapability,
          agentSwarmAuthorization: "none",
        });
        const checkpoint = await runtimeRun.run(async () => {
          const result = await recordRuntimeCompactionCheckpoint({
            logger,
            session,
            runtimeRun,
            compactor: new FullCompactor({ provider, logger }),
            request: {
              protocol: active.provider,
              inputBudgetTokens: budget.inputBudgetTokens,
              phase: "standalone",
              targetRetainedTokens: 0,
              trigger: "manual",
            },
          });
          if (!result) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.CONFLICT,
              "当前会话没有可安全压缩的历史边界，或摘要模型未返回有效结果",
            );
          }
          return result;
        });
        compactResult = {
          beforeMessageCount: checkpoint.beforeMessageCount,
          afterMessageCount: checkpoint.afterMessageCount,
        };
      } catch (error) {
        operationError = error;
      }
      const cleanupFailures: unknown[] = [];
      try {
        ledger?.close();
      } catch (error) {
        cleanupFailures.push(error);
      }
      try {
        await pluginActivationScope.dispose();
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (operationError !== undefined && cleanupFailures.length > 0) {
        throw new AggregateError(
          [operationError, ...cleanupFailures],
          "Desktop compaction and cleanup failed",
          { cause: operationError },
        );
      }
      if (operationError !== undefined) throw operationError;
      if (cleanupFailures.length > 0) {
        throw new AggregateError(cleanupFailures, "Desktop compaction cleanup failed");
      }
      if (!compactResult) throw new Error("Desktop compaction completed without a result");
      return compactResult;
    });
    const session = await this.context.requireSession(canonical, sessionId);
    this.context.publishSession(session);
    this.context.publishTranscriptUpdate(canonical, sessionId, "truncate");
    return { session, compacted: true, ...result };
  }
}
