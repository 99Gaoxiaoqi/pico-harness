/**
 * GOV-26：AgentRuntime 装配原语。Provider 配置解析、工具 registry 构建/裁剪、
 * 后台策略准入与上下文预算都在这里；agent-runtime.ts 只做组合调度。
 */
import { ContextOverflowError, isAbortError, type ProviderKind } from "@pico/core";
import type { AskUserHandler } from "@pico/pico-host/ask-user-tool";
import type { BackgroundManager } from "@pico/pico-host/background-manager";
import {
  BackgroundPolicyViolationError,
  prepareBackgroundAutonomousPolicy,
  type PreparedBackgroundAutonomousPolicy,
} from "@pico/pico-host/background-autonomous-policy";
import {
  buildDefaultToolRegistry,
  type DefaultToolRegistryOptions,
} from "@pico/pico-host/default-registry";
import type { GoalManager } from "@pico/runtime/goal-manager";
import type { HookTrustAuthority } from "@pico/pico-host/hooks/trust/store";
import { logger } from "@pico/pico-host/logger";
import type { SessionRuntime } from "@pico/pico-host/session-runtime";
import type { SkillLoader, Skill } from "@pico/pico-host/skill-catalog";
import type { ToolRegistry } from "@pico/pico-host/tool-registry";
import type { ToolExecutionContext } from "@pico/pico-host/tool-registry-contract";
import type { WorkspaceRoots } from "@pico/pico-host/workspace-roots";
import { FetchURLTool } from "@pico/pico-host/web-tools";
import { WorkspaceTrustStore } from "@pico/pico-host/workspace-trust";
import {
  createContextBudget,
  type ContextBudget,
} from "@pico/runtime/context-budget";
import type { ProviderConfig } from "@pico/runtime/provider-config";
import { resolveProviderProfile } from "@pico/runtime";
import type { RequestSandboxBoundaryHandler } from "@pico/runtime/request-sandbox-boundary";
import type { RunAgentCliOptions, RuntimeExecution } from "@pico/runtime/runtime-contract";
import type { ToolDisclosure } from "@pico/runtime/tool-disclosure";
import type { ToolHostKind } from "@pico/runtime/tool-surface";
import type { TodoStore } from "@pico/storage/todo-store";
import type { RunAgentCliDependencies } from "./agent-runtime.js";

export async function resolveBackgroundCredential(
  options: RunAgentCliOptions,
  execution: RuntimeExecution,
  dependencies: RunAgentCliDependencies,
): Promise<string | undefined> {
  if (execution.kind === "foreground" || dependencies.provider !== undefined) return undefined;
  // Background auth is injected by the host after resolving the trusted Provider and
  // checking its durable credentialRef identity, never from the Automation RPC input.
  if (options.auth === "none") return undefined;
  if (options.apiKey !== undefined) {
    throw new Error("后台执行拒绝直接传入 apiKey；请使用 credentialRef 和系统凭证库。");
  }
  if (options.credentialRef === undefined || dependencies.credentialResolver === undefined) {
    throw new Error("后台执行缺少 credentialRef 或系统凭证解析器，已按 fail-closed 拒绝。");
  }
  return dependencies.credentialResolver.resolve(options.credentialRef);
}

export function resolveProviderConfig(
  options: RunAgentCliOptions,
  allowMissingNetworkConfig: boolean,
): ProviderConfig {
  const baseURL = options.baseURL;
  const apiKey = options.auth === "none" ? "" : options.apiKey;
  const model = options.model ?? defaultModel(options.provider ?? "openai");

  if (!allowMissingNetworkConfig && (!baseURL || (options.auth !== "none" && !apiKey))) {
    throw new Error("缺少 Provider 配置:宿主必须从用户模型路由注入 baseURL 和 apiKey");
  }

  return {
    baseURL: baseURL ?? "",
    apiKey: apiKey ?? "",
    ...(options.auth ? { auth: options.auth } : {}),
    model,
    ...(options.modelRouteId ? { routeId: options.modelRouteId } : {}),
    ...(options.modelCapabilities ? { capabilities: options.modelCapabilities } : {}),
    ...(options.thinkingEffort !== undefined ? { thinkingEffort: options.thinkingEffort } : {}),
  };
}

export function defaultModel(kind: ProviderKind): string {
  switch (kind) {
    case "responses":
      return "gpt-4.1";
    case "openai":
      return "glm-5.2";
    case "claude":
      return "claude-3-5-sonnet";
  }
}

export function buildContextRuntime(
  kind: ProviderKind,
  config: ProviderConfig,
): { budget: ContextBudget } {
  const protocol = kind === "openai" ? "openai" : kind;
  const profile = resolveProviderProfile(protocol, config.model);
  const capabilities = config.capabilities;
  const budget = createContextBudget({
    ...profile,
    contextWindowTokens: capabilities?.contextWindowTokens ?? profile.contextWindowTokens,
    maxOutputTokens: capabilities?.maxOutputTokens ?? profile.maxOutputTokens,
  });
  if (capabilities?.contextSource === "config") {
    budget.declaredContextWindowTokens = capabilities.contextWindowTokens;
  }
  return { budget };
}

export function buildRegistry(
  workDir: string,
  backgroundManager: BackgroundManager,
  goalManager?: GoalManager,
  todoStore?: TodoStore,
  toolDisclosure?: ToolDisclosure,
  workspaceRoots?: WorkspaceRoots,
  askUserHandler?: AskUserHandler,
  codeIntelligence?: SessionRuntime["codeIntelligence"],
  excludeSensitiveGrepFiles?: boolean | ((path: string | undefined) => boolean),
  processSandbox?: DefaultToolRegistryOptions["processSandbox"],
  activateSkillHooks?: (skill: Skill<HookTrustAuthority>) => void | Promise<void>,
  skillLoader?: SkillLoader<HookTrustAuthority>,
  env?: NodeJS.ProcessEnv,
  bashTimeoutMs?: number,
  plan?: DefaultToolRegistryOptions["plan"],
  hostKind?: ToolHostKind,
  onToolGroupLoaded?: (groupId: string, toolNames: readonly string[]) => void,
  sessionTasks?: DefaultToolRegistryOptions["sessionTasks"],
  requestSandboxBoundaryHandler?: RequestSandboxBoundaryHandler<ToolExecutionContext>,
  sessionArtifacts?: DefaultToolRegistryOptions["sessionArtifacts"],
  canRunManagedCodeIntelligence?: DefaultToolRegistryOptions["canRunManagedCodeIntelligence"],
  toolResultArchive?: DefaultToolRegistryOptions["toolResultArchive"],
): ToolRegistry {
  return buildDefaultToolRegistry(workDir, {
    deferWorkspaceBoundary: true,
    ...(toolResultArchive ? { toolResultArchive } : {}),
    backgroundManager,
    ...(goalManager !== undefined ? { goalManager } : {}),
    ...(todoStore !== undefined ? { todoStore } : {}),
    ...(toolDisclosure !== undefined ? { toolDisclosure } : {}),
    ...(workspaceRoots !== undefined ? { workspaceRoots } : {}),
    ...(askUserHandler !== undefined ? { askUserHandler } : {}),
    ...(codeIntelligence !== undefined ? { codeIntelligence } : {}),
    ...(excludeSensitiveGrepFiles !== undefined ? { excludeSensitiveGrepFiles } : {}),
    ...(processSandbox !== undefined ? { processSandbox } : {}),
    ...(activateSkillHooks !== undefined ? { activateSkillHooks } : {}),
    ...(skillLoader !== undefined ? { skillLoader } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(bashTimeoutMs !== undefined ? { bashTimeoutMs } : {}),
    ...(hostKind !== undefined ? { hostKind } : {}),
    ...(onToolGroupLoaded !== undefined ? { onToolGroupLoaded } : {}),
    ...(sessionTasks !== undefined ? { sessionTasks } : {}),
    ...(sessionArtifacts !== undefined ? { sessionArtifacts } : {}),
    ...(canRunManagedCodeIntelligence !== undefined ? { canRunManagedCodeIntelligence } : {}),
    ...(requestSandboxBoundaryHandler !== undefined ? { requestSandboxBoundaryHandler } : {}),
  });
}

export async function prepareBackgroundExecution(
  execution: Extract<RuntimeExecution, { kind: "background" }>,
  workDir: string,
  options: RunAgentCliOptions,
  dependencies: RunAgentCliDependencies,
  picoHome: string,
): Promise<PreparedBackgroundAutonomousPolicy> {
  if (options.collaborationMode === "plan" || options.collaborationMode === "research") {
    throw new BackgroundPolicyViolationError(
      "invalid_policy",
      "后台无人值守执行不支持 Plan 协作模式。",
    );
  }
  if ((options.addDirs?.length ?? 0) > 0) {
    throw new BackgroundPolicyViolationError(
      "invalid_policy",
      "后台执行只允许访问 Job 绑定的真实工作区，不接受 addDirs。",
    );
  }
  if (options.mcpConfigPath) {
    throw new BackgroundPolicyViolationError(
      "invalid_policy",
      "后台 MCP 配置只能由 Job policySnapshot 绑定的工作区固定配置加载。",
    );
  }
  if (
    dependencies.mcpManager ||
    dependencies.mcpConfigSources ||
    dependencies.hookService ||
    dependencies.scheduleDraftCoordinator
  ) {
    throw new BackgroundPolicyViolationError(
      "invalid_policy",
      "后台执行不得复用前台 MCP、Hook 或定时草案交互宿主。",
    );
  }
  if (dependencies.runtimeState || dependencies.resumeExistingSession) {
    throw new BackgroundPolicyViolationError(
      "invalid_policy",
      "后台执行不得复用可能携带前台 LSP、权限或未完成轮次的 runtimeState。",
    );
  }
  return prepareBackgroundAutonomousPolicy({
    diagnostics: logger,
    workDir,
    policy: execution.policy,
    trustStore:
      dependencies.backgroundTrustStore ??
      new WorkspaceTrustStore({ userStateDirectory: picoHome }),
  });
}

export function pruneRegistryToBackgroundAllowlist(
  registry: ToolRegistry,
  policy: PreparedBackgroundAutonomousPolicy,
): void {
  for (const tool of registry.getAvailableTools()) {
    if (!policy.allowedTools.has(tool.name)) registry.unregisterForHostPolicy(tool.name);
  }
  const fetchUrl = registry.getTool("fetch_url");
  if (policy.snapshot.toolNetworkPolicy === "allowlist" && fetchUrl instanceof FetchURLTool) {
    fetchUrl.setAuthorizeUrl((url) => {
      const hostname = url.hostname
        .replace(/^\[|\]$/g, "")
        .replace(/\.$/, "")
        .toLowerCase();
      if (!policy.allowedToolNetworkHosts.has(hostname)) {
        throw new Error(
          `[background:network_denied] 重定向主机 ${hostname} 不在 Job 工具网络 allowlist 中。`,
        );
      }
    });
  }
}

export function pruneRegistryToCommandAllowlist(
  registry: ToolRegistry,
  requestedTools: readonly string[],
): void {
  const normalized = requestedTools.map((tool) => tool.trim());
  if (normalized.some((tool) => tool.length === 0)) {
    throw new Error("Markdown command allowed-tools 含空值，已拒绝执行。");
  }
  const available = new Set(registry.getAvailableTools().map((tool) => tool.name));
  const unknown = [...new Set(normalized.filter((tool) => !available.has(tool)))];
  if (unknown.length > 0) {
    throw new Error(`Markdown command allowed-tools 包含未知工具: ${unknown.join(", ")}`);
  }
  const allowed = new Set(normalized);
  for (const tool of registry.getAvailableTools()) {
    if (!allowed.has(tool.name)) registry.unregisterForHostPolicy(tool.name);
  }
}

export function classifyStopFailure(error: unknown): string {
  if (isAbortError(error)) return "abort";
  if (error instanceof ContextOverflowError) return "context";
  const message = error instanceof Error ? error.message : String(error);
  return /provider|model|429|rate limit|network/iu.test(message) ? "provider" : "internal";
}
