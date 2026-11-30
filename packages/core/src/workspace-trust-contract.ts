/** A host's explicit decision for one workspace trust request. */
export type WorkspaceTrustDecision = "trust" | "deny";

/**
 * Stable disclosure shown before granting workspace authority. The list is a
 * cross-surface contract (CLI and daemon) so both entry points describe the
 * same granted capabilities.
 */
export const WORKSPACE_TRUST_RISKS = Object.freeze([
  "读取 AGENTS.md 以及项目 Skills，并把它们作为 Agent 指令",
  "启动 .pico/config.json 配置的 LSP 进程",
  "启动项目配置的 MCP 服务与 Hook 命令",
  "使用项目配置的额外工作区目录",
] as const);

/** Information a host may present before it grants workspace authority. */
export interface WorkspaceTrustPromptRequest {
  readonly workspacePath: string;
  readonly risks: readonly string[];
}

/**
 * Host-owned interaction port.  The trust policy never depends on readline,
 * Electron, or another presentation implementation.
 */
export interface WorkspaceTrustPrompt {
  requestTrust(request: WorkspaceTrustPromptRequest): Promise<WorkspaceTrustDecision>;
}
