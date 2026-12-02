import { DocumentTool } from "./document-tool.js";
import { ViewImageTool } from "./view-image-tool.js";
import { ArchiveReadTool } from "./archive-read-tool.js";
import type { BoundToolResultArchiveReader } from "@pico/runtime/tool-result-archive";
import { SkillLoader, SkillViewTool, type Skill } from "./skill-catalog.js";
import { WorkspaceTodoStore } from "./workspace-todo-store.js";
import type { HookTrustAuthority } from "@pico/pico-host/hooks/trust/store";
import type { PlanHandoffController } from "@pico/runtime/plan-handoff";
import { GoalManager } from "@pico/runtime/goal-manager";
import { BackgroundManager } from "@pico/pico-host/background-manager";
import { ToolRegistry, type ToolRegistryDiagnostics } from "@pico/pico-host/tool-registry";
import { sharedToolResourceAuthority } from "@pico/runtime/tool-resource-authority";
import { TaskListTool, TaskOutputTool, TaskStopTool } from "@pico/runtime/background-task-tools";
import { BashTool } from "@pico/pico-host/bash-tool";
import { ReadFileTool } from "@pico/pico-host/read-file-tool";
import { WriteFileTool } from "@pico/pico-host/write-file-tool";
import type { BoundSessionArtifactAuthority } from "./session-artifact-writer.js";
import { EditFileTool } from "@pico/pico-host/edit-file-tool";
import { GlobTool } from "@pico/pico-host/glob-tool";
import { GrepTool } from "@pico/pico-host/grep-tool";
import { logger } from "@pico/pico-host/logger";
import {
  CancelPlanTool,
  SubmitPlanTool,
  UpdatePlanTool,
  type PlanCoordinatorFactory,
} from "@pico/runtime/plan-tools";
import { TodoTool } from "@pico/runtime/todo-tool";
import {
  CreateGoalTool,
  GetGoalTool,
  PauseGoalTool,
  ResumeGoalTool,
  ClearGoalTool,
} from "@pico/runtime/goal-tools";
import { FetchURLTool, WebSearchTool } from "@pico/pico-host/web-tools";
import { ToolDisclosure } from "@pico/runtime/tool-disclosure";
import { LoadToolsTool, SearchToolsTool } from "@pico/runtime/tool-discovery-tools";
import { getAvailableDeferredGroups, type ToolHostKind } from "@pico/runtime/tool-surface";
import { registerAskUserTool, type AskUserHandler } from "@pico/pico-host/ask-user-tool";
import { WorkspaceRoots, buildWorkspaceBoundaryMiddleware } from "@pico/pico-host/workspace-roots";
import type { CodeIntelligenceService } from "./code-intelligence/code-intelligence-types.js";
import { createCodeIntelligenceTools } from "./code-intelligence-tools.js";
import type { WorkspaceSandboxConfig } from "@pico/pico-host/workspace-sandbox";
import type { SandboxProfile } from "@pico/pico-host/process-sandbox";
import { ExploreRepoTool } from "@pico/pico-host/explore-repo-tool";
import { FileWorkerTool } from "./file-worker-tool.js";
import { guardManagedHostRead } from "./managed-host-read-guard.js";
import type { BaseTool, ToolExecutionContext } from "./tool-registry-contract.js";
import {
  createSessionTaskTools,
  type BoundSessionTaskAuthority,
} from "@pico/runtime/session-task-tools";
import {
  RequestSandboxBoundaryTool,
  type RequestSandboxBoundaryHandler,
} from "@pico/runtime/request-sandbox-boundary";

const toolRegistryDiagnostics: ToolRegistryDiagnostics = {
  info(contextOrMessage, message) {
    if (typeof contextOrMessage === "string") logger.info(contextOrMessage);
    else logger.info(contextOrMessage, message);
  },
  warn(contextOrMessage, message) {
    if (typeof contextOrMessage === "string") logger.warn(contextOrMessage);
    else logger.warn(contextOrMessage, message);
  },
};

export interface DefaultProcessSandboxDescriptor {
  readonly profile: SandboxProfile;
  readonly bypass?: boolean;
  readonly config?: Partial<WorkspaceSandboxConfig>;
  readonly scratchRoot?: string;
  readonly generation?: number;
  readonly boundaryRevision?: number;
  /** True when deny/protected-metadata rules cannot be represented by the OS process policy. */
  readonly hasUnsupportedDenyEntries?: boolean;
  readonly readRoots?: readonly string[];
  readonly writeRoots?: readonly string[];
  readonly readFiles?: readonly string[];
  readonly writeFiles?: readonly string[];
  readonly windowsNetworkReceipt?: string;
  readonly windowsTaskId?: string;
  readonly windowsControlRoot?: string;
}

export interface DefaultToolRegistryOptions {
  toolResultArchive?: BoundToolResultArchiveReader;
  /** Read/Write/Edit/Glob/Grep 与请求边界共享的工作区根集合。 */
  workspaceRoots?: WorkspaceRoots;
  /** Host 将工作区 ask/full-access 与审批合并处理时，关闭这里的严格前置拒绝。 */
  deferWorkspaceBoundary?: boolean;
  /** 仅可信宿主注入的进程沙箱策略；未传表示 danger-full-access。 */
  processSandbox?: DefaultProcessSandboxDescriptor & {
    /** Resolve the latest durable Session boundary for each Bash invocation. */
    resolveSandbox?: () => DefaultProcessSandboxDescriptor;
    /** Consumes a Host-approved one-shot expansion or reads a Session expansion. */
    consumeNetworkAuthorization?: (toolCallId: string | undefined) => boolean | string;
  };
  backgroundManager?: BackgroundManager;
  /** Session-scoped durable task authority shared by model tools and prompt injection. */
  sessionTasks?: BoundSessionTaskAuthority;
  sessionArtifacts?: BoundSessionArtifactAuthority;
  /**
   * Goal Manager 单例(ROADMAP 3.5)。三个 Goal 工具共享此实例,
   * host 创建后同时传给 engine(经 AgentEngineOptions.goalManager),
   * 确保工具改的状态与 PromptComposer / Grace Call 看到的一致。
   * 未提供则不注册 Goal 工具(向后兼容:无 Goal Mode 能力)。
   */
  goalManager?: GoalManager;
  /**
   * TodoStore 单例(ROADMAP 补充任务 2026-07-07)。
   * host 创建后同时传给 registry(TodoTool)与 PromptComposer,
   * 确保工具改的状态与 Composer 注入 prompt 时看到的一致——
   * 对标 GoalManager 注入范式,根治历史上 TodoTool/Composer 各 new 各的跨实例不可见 bug。
   * 未提供则内部 new(向后兼容,单实例场景仍可用)。
   */
  todoStore?: WorkspaceTodoStore;
  /**
   * 工具渐进披露状态机(ROADMAP 5.4)。
   * 注入后:额外注册 load_tools + search_tools 元工具。
   * load_tools 组级激活（枚举选择），search_tools 兜底检索动态工具。
   * 必须与 AgentEngine 传入的是同一实例,确保 registry 的 disclose 与 loop 的 pickForLLM 同步。
   * 未提供则不启用渐进披露(全量工具喂给 LLM,行为不变)。
   */
  toolDisclosure?: ToolDisclosure;
  /**
   * 宿主类型（surface 亲和性过滤用）。默认 "cli"。
   * background/headless 宿主下部分工具不注册；deferred 组列表按宿主过滤。
   */
  hostKind?: ToolHostKind;
  /** load_tools 组级激活成功的 durable 审计回调；新 Turn 不恢复历史激活。 */
  onToolGroupLoaded?: (groupId: string, toolNames: readonly string[]) => void;
  /** 仅在宿主提供结构化交互 UI 时注册 ask_user，避免无 UI 的运行永久等待。 */
  askUserHandler?: AskUserHandler;
  /** 只有宿主持有完整边界审批与应用事务时才暴露请求工具。 */
  requestSandboxBoundaryHandler?: RequestSandboxBoundaryHandler<ToolExecutionContext>;
  /** Plan/只读子代理可动态隐藏凭据文件；`full-access` 主会话保持完整读权。 */
  excludeSensitiveGrepFiles?: boolean | ((path: string | undefined) => boolean);
  /** 宿主启动后注入的 LSP / Repo Map 统一服务。 */
  codeIntelligence?: CodeIntelligenceService;
  /** Proves the session's read-only code worker matches the current managed boundary. */
  canRunManagedCodeIntelligence?: (generation: number) => boolean;
  /** Skill frontmatter hooks 只在当前 Agent run 激活。 */
  activateSkillHooks?: (skill: Skill<HookTrustAuthority>) => void | Promise<void>;
  /** 宿主冻结的统一 Skill Catalog（含受信 Plugin 来源）。 */
  skillLoader?: SkillLoader<HookTrustAuthority>;
  /** Plan 模式的 durable coordinator 与 run-scoped handoff latch。 */
  plan?: {
    coordinator: PlanCoordinatorFactory;
    handoff: PlanHandoffController;
    sessionId: string;
    runId: () => string;
    mode: "planning" | "execution";
    planId?: string;
  };
  /** Host-owned process environment for tools that intentionally inherit it. */
  env?: NodeJS.ProcessEnv;
  /** Host-owned foreground Bash deadline; omitted callers retain the 30s default. */
  bashTimeoutMs?: number;
}

export function buildDefaultToolRegistry(
  workDir: string,
  options: DefaultToolRegistryOptions = {},
): ToolRegistry {
  const {
    backgroundManager = new BackgroundManager(),
    sessionTasks,
    sessionArtifacts,
    goalManager,
    todoStore,
    toolDisclosure,
    askUserHandler,
    requestSandboxBoundaryHandler,
    excludeSensitiveGrepFiles,
    codeIntelligence,
    canRunManagedCodeIntelligence,
    activateSkillHooks,
    skillLoader,
    plan,
    env,
    bashTimeoutMs,
    workspaceRoots,
    deferWorkspaceBoundary = false,
    processSandbox,
    hostKind = "cli",
    onToolGroupLoaded,
  } = options;
  const roots = workspaceRoots ?? WorkspaceRoots.createSync(workDir);
  const registry = new ToolRegistry(sharedToolResourceAuthority, toolRegistryDiagnostics);
  const fileTool = (tool: BaseTool): BaseTool =>
    processSandbox
      ? new FileWorkerTool(tool, {
          roots,
          workDir,
          resolveSandbox: processSandbox.resolveSandbox ?? (() => processSandbox),
          ...(sessionArtifacts ? { artifacts: sessionArtifacts } : {}),
          excludeSensitiveFiles: Boolean(excludeSensitiveGrepFiles),
        })
      : tool;
  const codeReadTool = (tool: BaseTool): BaseTool =>
    processSandbox
      ? guardManagedHostRead(tool, () => {
          const sandbox = processSandbox.resolveSandbox?.() ?? processSandbox;
          return {
            ...sandbox,
            bypass:
              sandbox.bypass === true ||
              (sandbox.generation !== undefined &&
                canRunManagedCodeIntelligence?.(sandbox.generation) === true),
          };
        })
      : tool;
  // 必须先于 host 后续挂载的审批中间件,避免一次审批扩大文件系统边界。
  if (!deferWorkspaceBoundary) registry.useRequest(buildWorkspaceBoundaryMiddleware(roots));
  registry.register(fileTool(new ReadFileTool(roots, options.toolResultArchive)));
  if (sessionArtifacts) {
    registry.register(new DocumentTool(sessionArtifacts));
    registry.register(new ViewImageTool(sessionArtifacts));
  }
  if (options.toolResultArchive) registry.register(new ArchiveReadTool(options.toolResultArchive));
  registry.register(fileTool(new WriteFileTool(roots, sessionArtifacts)));
  registry.register(fileTool(new EditFileTool(roots)));
  registry.register(
    new BashTool(workDir, backgroundManager, {
      ...(processSandbox
        ? {
            sandbox: {
              workspaceRoots: roots,
              profile: processSandbox.profile,
              ...(processSandbox.config ? { config: processSandbox.config } : {}),
              ...(processSandbox.scratchRoot ? { scratchRoot: processSandbox.scratchRoot } : {}),
              ...(processSandbox.generation !== undefined
                ? { generation: processSandbox.generation }
                : {}),
              ...(processSandbox.boundaryRevision !== undefined
                ? { boundaryRevision: processSandbox.boundaryRevision }
                : {}),
              ...(processSandbox.hasUnsupportedDenyEntries !== undefined
                ? { hasUnsupportedDenyEntries: processSandbox.hasUnsupportedDenyEntries }
                : {}),
              ...(processSandbox.readRoots ? { readRoots: processSandbox.readRoots } : {}),
              ...(processSandbox.writeRoots ? { writeRoots: processSandbox.writeRoots } : {}),
              ...(processSandbox.readFiles ? { readFiles: processSandbox.readFiles } : {}),
              ...(processSandbox.writeFiles ? { writeFiles: processSandbox.writeFiles } : {}),
              ...(processSandbox.windowsNetworkReceipt
                ? { windowsNetworkReceipt: processSandbox.windowsNetworkReceipt }
                : {}),
              ...(processSandbox.windowsTaskId
                ? { windowsTaskId: processSandbox.windowsTaskId }
                : {}),
              ...(processSandbox.windowsControlRoot
                ? { windowsControlRoot: processSandbox.windowsControlRoot }
                : {}),
              ...(processSandbox.consumeNetworkAuthorization
                ? { consumeNetworkAuthorization: processSandbox.consumeNetworkAuthorization }
                : {}),
            },
          }
        : {}),
      ...(processSandbox?.resolveSandbox
        ? {
            resolveSandbox: () => ({
              workspaceRoots: roots,
              ...processSandbox.resolveSandbox!(),
              ...(processSandbox.consumeNetworkAuthorization
                ? { consumeNetworkAuthorization: processSandbox.consumeNetworkAuthorization }
                : {}),
            }),
          }
        : {}),
      ...(env ? { env } : {}),
      ...(bashTimeoutMs !== undefined ? { timeoutMs: bashTimeoutMs } : {}),
    }),
  );
  registry.register(
    new TaskListTool(
      backgroundManager,
      sessionTasks
        ? {
            list: () =>
              sessionTasks.repository.queryTasks({ sessionId: sessionTasks.sessionId, limit: 200 }),
          }
        : undefined,
    ),
  );
  registry.register(new TaskOutputTool(backgroundManager));
  registry.register(new TaskStopTool(backgroundManager));
  if (sessionTasks) {
    for (const tool of createSessionTaskTools({
      ...sessionTasks,
      onObserverError:
        sessionTasks.onObserverError ??
        (({ sessionId, revision, error }) => {
          logger.warn(
            { sessionId, revision, error: String(error) },
            "[SessionTasks] resource_changed 通知失败",
          );
        }),
    })) {
      registry.register(tool);
    }
  }
  registry.register(
    new SkillViewTool(
      skillLoader ?? new SkillLoader<HookTrustAuthority>(workDir, { logger }),
      activateSkillHooks,
      processSandbox
        ? {
            workDir,
            resolveSandbox: processSandbox.resolveSandbox ?? (() => processSandbox),
            writablePaths: () => [
              ...roots.list(),
              ...roots
                .boundarySnapshot()
                .filter((entry) => entry.access === "write")
                .map((entry) => entry.path),
              ...((processSandbox.resolveSandbox?.() ?? processSandbox).writeRoots ?? []),
            ],
          }
        : undefined,
    ),
  );
  registry.register(fileTool(new GlobTool(roots)));
  registry.register(
    fileTool(
      new GrepTool(roots, {
        diagnostics: logger,
        ...(excludeSensitiveGrepFiles !== undefined
          ? { excludeSensitiveFiles: excludeSensitiveGrepFiles }
          : {}),
        ...(processSandbox
          ? {
              processSandbox: {
                profile: processSandbox.profile,
                ...(processSandbox.config ? { config: processSandbox.config } : {}),
                ...(processSandbox.scratchRoot ? { scratchRoot: processSandbox.scratchRoot } : {}),
                ...(processSandbox.generation !== undefined
                  ? { generation: processSandbox.generation }
                  : {}),
                ...(processSandbox.hasUnsupportedDenyEntries !== undefined
                  ? { hasUnsupportedDenyEntries: processSandbox.hasUnsupportedDenyEntries }
                  : {}),
                ...(processSandbox.readRoots ? { readRoots: processSandbox.readRoots } : {}),
                ...(processSandbox.writeRoots ? { writeRoots: processSandbox.writeRoots } : {}),
                ...(processSandbox.readFiles ? { readFiles: processSandbox.readFiles } : {}),
                ...(processSandbox.writeFiles ? { writeFiles: processSandbox.writeFiles } : {}),
                ...(env ? { env } : {}),
              },
            }
          : {}),
        ...(processSandbox?.resolveSandbox
          ? {
              resolveSandbox: () => ({
                ...processSandbox.resolveSandbox!(),
                ...(env ? { env } : {}),
              }),
            }
          : {}),
      }),
    ),
  );
  // TodoTool 持有 host 注入的 TodoStore 单例,与 PromptComposer 共享同一实例。
  // 未注入时降级为内部 new,保持向后兼容(单实例场景不受跨实例 bug 影响)。
  registry.register(new TodoTool(todoStore ?? new WorkspaceTodoStore(workDir, {}, logger)));
  if (plan) {
    if (plan.mode === "planning") {
      registry.register(
        new SubmitPlanTool<ToolExecutionContext>(
          plan.coordinator,
          plan.handoff,
          plan.sessionId,
          plan.runId,
        ),
      );
    } else {
      if (!plan.planId) throw new Error("Execution plan registry requires planId");
      registry.register(new UpdatePlanTool<ToolExecutionContext>(plan.coordinator, plan.planId));
      registry.register(new CancelPlanTool(plan.coordinator, plan.planId));
    }
  }
  // Goal Mode 工具:三工具共享同一个 goalManager 单例(由 host 注入)。
  // 单例约束:goalManager 必须与传给 AgentEngine 的是同一实例,
  // 否则工具改的状态 PromptComposer/Grace Call 看不到。
  // 注:TodoStore 自 2026-07-07 起也走 host 注入单例,同一问题已根治。
  if (goalManager) {
    registry.register(new CreateGoalTool(goalManager));
    registry.register(new GetGoalTool(goalManager));
    registry.register(new PauseGoalTool(goalManager));
    registry.register(new ResumeGoalTool(goalManager));
    registry.register(new ClearGoalTool(goalManager));
  }
  if (askUserHandler) registerAskUserTool(registry, askUserHandler);
  if (requestSandboxBoundaryHandler) {
    registry.register(
      new RequestSandboxBoundaryTool<ToolExecutionContext>(requestSandboxBoundaryHandler),
    );
  }
  registry.register(new FetchURLTool());
  registry.register(new WebSearchTool(env));
  if (codeIntelligence) {
    for (const tool of createCodeIntelligenceTools(workDir, codeIntelligence)) {
      registry.register(codeReadTool(tool));
    }
    registry.register(fileTool(new ExploreRepoTool(workDir, codeIntelligence)));
  }
  // 渐进披露(ROADMAP 5.4):注入 disclosure 时注册 load_tools + search_tools。
  // load_tools 组级激活（枚举选择当前宿主可用的 deferred 组，零歧义）；
  // search_tools 兜底检索动态工具（MCP/Plugin，实时数据源保证后续注册可检索）。
  if (toolDisclosure) {
    const deferredGroups = getAvailableDeferredGroups(hostKind);
    if (deferredGroups.length > 0) {
      registry.register(
        new LoadToolsTool(
          deferredGroups,
          toolDisclosure,
          () => registry.getAvailableTools().map((tool) => tool.name),
          {
            ...(onToolGroupLoaded ? { onGroupLoaded: onToolGroupLoaded } : {}),
          },
        ),
      );
    }
    registry.register(new SearchToolsTool(() => registry.getAvailableTools(), toolDisclosure));
  }
  return registry;
}
