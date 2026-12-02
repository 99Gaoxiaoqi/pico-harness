import { analyzeHardlineCommand, isDangerousCommand } from "@pico/runtime/approval-policy";
import { initializeBashParser } from "@pico/runtime/bash-hardline";
import { bashCommandFromArgs } from "@pico/runtime/bash-paths";
import { classifyBashCommand, type BashSafetyClassification } from "@pico/runtime/bash-safety";
import {
  classifyPowerShellCommand,
  type PowerShellSafetyClassification,
} from "@pico/runtime/powershell-safety";
import { isSensitiveCredentialPath } from "@pico/runtime/sensitive-path-policy";
import { createCodeIntelligenceTools } from "./code-intelligence-tools.js";
import type { CodeIntelligenceService } from "./code-intelligence/code-intelligence-types.js";
import { SkillLoader, SkillViewTool, type SkillCatalogLogger } from "./skill-catalog.js";
import { hostShellDialect } from "@pico/runtime/host-shell";
import type { SandboxProfile } from "./process-sandbox/index.js";
import { evaluateWorkspaceToolCall, type WorkspaceSandboxConfig } from "./workspace-sandbox.js";
import type { BaseTool, RequestMiddleware } from "./tool-registry-contract.js";
import { ToolRegistry, type ToolRegistryDiagnostics } from "./tool-registry.js";
import { BashTool } from "./bash-tool.js";
import type { BoundToolResultArchiveReader } from "@pico/runtime/tool-result-archive";
import { ArchiveReadTool } from "./archive-read-tool.js";
import { ReadFileTool } from "./read-file-tool.js";
import { WriteFileTool } from "./write-file-tool.js";
import { EditFileTool } from "./edit-file-tool.js";
import { GlobTool } from "./glob-tool.js";
import { GrepTool, type GrepDiagnostics } from "./grep-tool.js";
import { FileWorkerTool } from "./file-worker-tool.js";
import { guardManagedHostRead } from "./managed-host-read-guard.js";
import { WebSearchTool } from "./web-tools.js";
import { buildWorkspaceBoundaryMiddleware, WorkspaceRoots } from "./workspace-roots.js";

export interface ChildAgentProcessSandbox {
  readonly config?: Partial<WorkspaceSandboxConfig>;
  readonly scratchRoot?: string;
  readonly generation?: number;
}

export type ChildAgentToolConstructor = (
  workDir: string,
  workspaceRoots?: WorkspaceRoots,
  processSandbox?: ChildAgentProcessSandbox,
  profile?: SandboxProfile,
) => BaseTool;

/** Tool constructors for the current configured child-session profiles. */
export function createChildAgentToolConstructors(
  diagnostics?: GrepDiagnostics,
  archive?: BoundToolResultArchiveReader,
): Readonly<Record<string, ChildAgentToolConstructor>> {
  const isolated = (
    tool: BaseTool,
    workDir: string,
    roots: WorkspaceRoots | undefined,
    sandbox: ChildAgentProcessSandbox | undefined,
    profile: SandboxProfile,
  ): BaseTool =>
    new FileWorkerTool(tool, {
      roots: roots ?? WorkspaceRoots.createSync(workDir),
      workDir,
      resolveSandbox: () => ({
        profile,
        generation: sandbox?.generation ?? roots?.generation() ?? 0,
      }),
      excludeSensitiveFiles: true,
    });
  return {
    read_file: (workDir, roots, sandbox, profile = "read-only") =>
      isolated(new ReadFileTool(roots ?? workDir, archive), workDir, roots, sandbox, profile),
    write_file: (workDir, roots, sandbox, profile = "workspace-write") =>
      isolated(new WriteFileTool(roots ?? workDir), workDir, roots, sandbox, profile),
    edit_file: (workDir, roots, sandbox, profile = "workspace-write") =>
      isolated(new EditFileTool(roots ?? workDir), workDir, roots, sandbox, profile),
    bash: (workDir, roots, processSandbox, profile = "workspace-write") =>
      new BashTool(workDir, undefined, {
        allowBackground: false,
        origin: "subagent",
        env: process.env,
        ...(roots
          ? {
              sandbox: {
                workspaceRoots: roots,
                profile,
                ...(processSandbox?.config ? { config: processSandbox.config } : {}),
                ...(processSandbox?.scratchRoot ? { scratchRoot: processSandbox.scratchRoot } : {}),
                ...(processSandbox?.generation !== undefined
                  ? { generation: processSandbox.generation }
                  : {}),
              },
            }
          : {}),
      }),
    glob: (workDir, roots, sandbox, profile = "read-only") =>
      isolated(new GlobTool(roots ?? workDir), workDir, roots, sandbox, profile),
    grep: (workDir, roots, processSandbox, profile = "read-only") =>
      isolated(
        new GrepTool(roots ?? workDir, {
          ...(diagnostics ? { diagnostics } : {}),
          excludeSensitiveFiles: true,
          processSandbox: {
            profile,
            ...(processSandbox?.config ? { config: processSandbox.config } : {}),
            ...(processSandbox?.scratchRoot ? { scratchRoot: processSandbox.scratchRoot } : {}),
            ...(processSandbox?.generation !== undefined
              ? { generation: processSandbox.generation }
              : {}),
          },
        }),
        workDir,
        roots,
        processSandbox,
        profile,
      ),
    web_search: () => new WebSearchTool(),
  };
}

/** Fixed read-only tool surface used by model-backed Hook verification. */
export function createHookVerifierRegistry(options: {
  readonly workDir: string;
  readonly workspaceRoots: WorkspaceRoots;
  readonly processSandbox: ChildAgentProcessSandbox;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly codeIntelligence?: CodeIntelligenceService;
  readonly toolResultArchive?: BoundToolResultArchiveReader;
  readonly diagnostics?: ToolRegistryDiagnostics;
  readonly skillLogger?: SkillCatalogLogger;
  readonly grepDiagnostics?: GrepDiagnostics;
}): ToolRegistry {
  const registry = new ToolRegistry(undefined, options.diagnostics);
  const isolatedVerifier = (tool: BaseTool): BaseTool =>
    new FileWorkerTool(tool, {
      roots: options.workspaceRoots,
      workDir: options.workDir,
      resolveSandbox: () => ({
        profile: "read-only",
        generation: options.processSandbox.generation ?? options.workspaceRoots.generation(),
      }),
      excludeSensitiveFiles: true,
    });
  registry.register(
    isolatedVerifier(new ReadFileTool(options.workspaceRoots, options.toolResultArchive)),
  );
  if (options.toolResultArchive) registry.register(new ArchiveReadTool(options.toolResultArchive));
  registry.register(
    guardManagedHostRead(
      new SkillViewTool(
        new SkillLoader(options.workDir, {
          ...(options.skillLogger ? { logger: options.skillLogger } : {}),
        }),
      ),
      () => ({ profile: "read-only" }),
    ),
  );
  const bash = new BashTool(options.workDir, undefined, {
    allowBackground: false,
    origin: "subagent",
    env: { ...options.env },
    sandbox: {
      workspaceRoots: options.workspaceRoots,
      profile: "read-only",
      ...(options.processSandbox.config ? { config: options.processSandbox.config } : {}),
      ...(options.processSandbox.scratchRoot
        ? { scratchRoot: options.processSandbox.scratchRoot }
        : {}),
      ...(options.processSandbox.generation !== undefined
        ? { generation: options.processSandbox.generation }
        : {}),
    },
  });
  (bash as BashTool & { readOnly?: boolean }).readOnly = true;
  registry.register(bash);
  registry.register(isolatedVerifier(new GlobTool(options.workspaceRoots)));
  registry.register(
    isolatedVerifier(
      new GrepTool(options.workspaceRoots, {
        ...(options.grepDiagnostics ? { diagnostics: options.grepDiagnostics } : {}),
        excludeSensitiveFiles: true,
        processSandbox: {
          profile: "read-only",
          ...(options.processSandbox.config ? { config: options.processSandbox.config } : {}),
          ...(options.processSandbox.scratchRoot
            ? { scratchRoot: options.processSandbox.scratchRoot }
            : {}),
          ...(options.processSandbox.generation !== undefined
            ? { generation: options.processSandbox.generation }
            : {}),
          env: { ...options.env },
        },
      }),
    ),
  );
  if (options.codeIntelligence) {
    for (const tool of createCodeIntelligenceTools(options.workDir, options.codeIntelligence)) {
      registry.register(guardManagedHostRead(tool, () => ({ profile: "read-only" })));
    }
  }
  registry.use(buildChildAgentSafetyMiddleware("explore", options));
  registry.useSafety(buildWorkspaceBoundaryMiddleware(options.workspaceRoots));
  return registry;
}

export function buildChildAgentSafetyMiddleware(
  mode: "explore" | "worker",
  config: {
    readonly workDir: string;
    readonly workspaceRoots: WorkspaceRoots;
    readonly processSandbox?: ChildAgentProcessSandbox;
  },
): RequestMiddleware {
  return async (call) => {
    if (call.name === "bash" && hostShellDialect() === "bash") {
      await initializeBashParser();
    }
    if (call.name === "read_file" || call.name === "grep") {
      const path = jsonStringField(call.arguments, "path");
      if (
        path !== undefined &&
        isSensitiveCredentialPath(config.workspaceRoots.resolveUnchecked(path))
      ) {
        return { allowed: false, reason: "子代理不允许读取密钥、.env 或凭据路径。" };
      }
    }
    if (config.processSandbox) {
      const decision = evaluateWorkspaceToolCall(
        call,
        config.workDir,
        config.workspaceRoots,
        config.processSandbox.config,
      );
      if (!decision.allowed) {
        return { allowed: false, reason: decision.reason ?? "子代理沙箱边界拒绝。" };
      }
    }
    if (mode === "explore" && call.name === "bash") {
      const command = bashCommandFromArgs(call.arguments);
      let classification: PowerShellSafetyClassification | BashSafetyClassification | undefined;
      if (command !== undefined) {
        try {
          classification =
            hostShellDialect() === "powershell"
              ? classifyPowerShellCommand(command)
              : classifyBashCommand(command);
        } catch {
          classification = undefined;
        }
      }
      if (classification?.kind !== "read-only") {
        return {
          allowed: false,
          reason: `子代理只读模式只允许可证明只读的 Bash${classification ? `；${classification.reason}` : ""}。`,
        };
      }
    }
    if (
      mode === "worker" &&
      (analyzeHardlineCommand(call.name, call.arguments, config.workDir).kind === "deny" ||
        isDangerousCommand(call.name, call.arguments))
    ) {
      return {
        allowed: false,
        reason: "worker 子代理禁止执行高危命令;请由主 Agent 或人工审批处理。",
      };
    }
    return { allowed: true };
  };
}

function jsonStringField(args: string, field: string): string | undefined {
  try {
    const value = (JSON.parse(args) as Record<string, unknown>)[field];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}
