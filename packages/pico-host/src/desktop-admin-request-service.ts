import { randomUUID } from "node:crypto";
import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import type { JsonValue, RuntimeRequest } from "@pico/protocol";
import type { WorkspaceTrustStore } from "./workspace-trust.js";
import type { PluginRuntimeSnapshotRegistry } from "./plugins/plugin-runtime-snapshot-registry.js";
import { PluginManagementService } from "./plugins/plugin-management-service.js";
import { createSessionHookRuntime } from "./hooks/runtime.js";
import { SessionForkService } from "./session-fork-service.js";
import { createSessionForkRuntimePort } from "./session-fork-runtime-port-adapter.js";
import { logger } from "./logger.js";
import { toJsonValue } from "./desktop-protocol-values.js";

/**
 * /hooks、/operations、/plugin 管理面只依赖工作区信任、插件快照与本地装配；
 * 不持有 Session/Run 状态。
 */
export interface DesktopAdminRequestContext {
  readonly picoHome: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly trustStore: WorkspaceTrustStore;
  readonly pluginRuntimeSnapshotRegistry: PluginRuntimeSnapshotRegistry;
  readonly requireTrustedWorkspace: (workspacePath: string) => Promise<string>;
}

export class DesktopAdminRequestService {
  constructor(private readonly context: DesktopAdminRequestContext) {}

  async manageHooks(params: RuntimeRequest<"hooks.manage">["params"]): Promise<JsonValue> {
    // /hooks 管理面（BLOCKED 收口）：每请求临时装配会话级 hook runtime——
    // 配置/信任/状态加载是无进程操作，reload 语义=下次 run 生效（与插件快照同构）。
    const canonical = await this.context.requireTrustedWorkspace(params.workspacePath);
    const pluginSnapshot = await this.context.pluginRuntimeSnapshotRegistry.get(canonical);
    const runtime = await createSessionHookRuntime({
      logger,
      workDir: canonical,
      picoHome: this.context.picoHome,
      env: this.context.env,
      workspaceTrustStore: this.context.trustStore,
      ...(pluginSnapshot.hookSources.length > 0
        ? { extensionSources: pluginSnapshot.hookSources }
        : {}),
      sessionId: `hooks-manage:${randomUUID()}`,
    });
    try {
      const management = runtime.management;
      const handlerId = params.handlerId;
      switch (params.action) {
        case "list":
          return toJsonValue({ result: { items: management.list() } });
        case "review":
          if (!handlerId) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "hooks.manage review 需要 handler-id",
            );
          }
          return toJsonValue({ result: { review: await management.review(handlerId) } });
        case "trust":
        case "enable":
        case "disable":
          if (!handlerId) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              `hooks.manage ${params.action} 需要 handler-id`,
            );
          }
          await (params.action === "trust"
            ? management.trust(handlerId)
            : params.action === "enable"
              ? management.enable(handlerId)
              : management.disable(handlerId));
          return toJsonValue({ result: { ok: true } });
        case "reload":
          return toJsonValue({ result: { reloaded: await management.reload() } });
      }
    } finally {
      await runtime.dispose();
    }
  }

  async manageOperations(
    params: RuntimeRequest<"operations.manage">["params"],
  ): Promise<JsonValue> {
    // /operations 处置面（BLOCKED 收口）：与 forkSession 同构装配 SessionForkService
    // （journal 落盘在 workDir 的 storage 目录，操作即 daemon 侧产生的事实）。
    const canonical = await this.context.requireTrustedWorkspace(params.workspacePath);
    const service = new SessionForkService({
      workDir: canonical,
      picoHome: this.context.picoHome,
      runtimePort: createSessionForkRuntimePort(),
    });
    try {
      switch (params.action) {
        case "list":
          if (params.operationId !== undefined) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "operations.manage list 不接受 operationId",
            );
          }
          return toJsonValue({ result: { operations: await service.listNeedsAttention() } });
        case "show": {
          if (!params.operationId) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              "operations.manage show 需要 operationId",
            );
          }
          const operation = await service.getOperation(params.operationId);
          if (!operation) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.NOT_FOUND,
              `Storage operation not found: ${params.operationId}`,
            );
          }
          return toJsonValue({ result: { operation } });
        }
        case "retry":
        case "abort": {
          if (!params.operationId || params.expectedVersion === undefined) {
            throw new RuntimeProtocolError(
              RUNTIME_ERROR_CODES.INVALID_PARAMS,
              `operations.manage ${params.action} 需要 operationId 与 expectedVersion`,
            );
          }
          const input = {
            operationId: params.operationId,
            expectedVersion: params.expectedVersion,
            reason: params.reason?.trim() || `requested via /operations ${params.action}`,
          };
          const operation =
            params.action === "retry"
              ? await service.retryNeedsAttention(input)
              : await service.abortNeedsAttention(input);
          return toJsonValue({ result: { operation } });
        }
      }
    } finally {
      service.close();
    }
  }

  async managePlugins(params: RuntimeRequest<"plugin.manage">["params"]): Promise<JsonValue> {
    // /plugin 管理面（BLOCKED 收口）：PluginManagementService 纯本地
    // （安装/信任/启停落盘 + trust store），每请求装配，运行时贡献由下一
    // Session 快照接管（与 hooks 同构）。trust 两阶段无状态化：confirm 用
    // fresh proposal 校验 confirmId+指纹，客户端无需持有 pending 状态。
    const canonical = await this.context.requireTrustedWorkspace(params.workspacePath);
    const service = new PluginManagementService({
      workDir: canonical,
      picoHome: this.context.picoHome,
      env: this.context.env,
    });
    const requireRef = (): {
      readonly id: string;
      readonly scope: "user" | "project" | "local";
    } => {
      if (!params.id || !params.scope) {
        throw new RuntimeProtocolError(
          RUNTIME_ERROR_CODES.INVALID_PARAMS,
          `plugin.manage ${params.action} 需要 id 与 scope`,
        );
      }
      return { id: params.id, scope: params.scope };
    };
    switch (params.action) {
      case "list":
        return toJsonValue({ result: { plugins: await service.list() } });
      case "inspect": {
        const reference = requireRef();
        return toJsonValue({ result: { plugin: await service.inspect(reference) } });
      }
      case "install": {
        if (!params.path || !params.scope) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.INVALID_PARAMS,
            "plugin.manage install 需要 path 与 scope",
          );
        }
        return toJsonValue({
          result: { install: await service.install(params.path, params.scope) },
        });
      }
      case "trust.prepare": {
        const reference = requireRef();
        return toJsonValue({ result: { proposal: await service.prepareTrust(reference) } });
      }
      case "trust.confirm": {
        const reference = requireRef();
        if (!params.confirmId || !params.fingerprint) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.INVALID_PARAMS,
            "plugin.manage trust.confirm 需要 confirmId 与 fingerprint",
          );
        }
        const proposal = await service.prepareTrust(reference);
        if (proposal.id !== params.confirmId || proposal.resourceDigest !== params.fingerprint) {
          throw new RuntimeProtocolError(
            RUNTIME_ERROR_CODES.CONFLICT,
            "Plugin 内容在确认期间发生变化，请重新 /plugin trust",
          );
        }
        await service.trust(proposal);
        return toJsonValue({ result: { ok: true } });
      }
      case "enable":
      case "disable": {
        const reference = requireRef();
        await (params.action === "enable" ? service.enable(reference) : service.disable(reference));
        return toJsonValue({ result: { ok: true } });
      }
    }
  }
}
