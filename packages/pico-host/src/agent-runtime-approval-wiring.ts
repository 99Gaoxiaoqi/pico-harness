/**
 * GOV-26：AgentRuntime 审批链。Hardline/Plan 安全门、交互权限链、审批 diff 与
 * write_file 提交绑定都在这里；agent-runtime.ts 只做组合与装配。
 */
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { RuntimePermissionMode, ToolCall } from "@pico/core";
import {
  canReadPath,
  canWritePath,
  type ExecutionBoundary,
} from "@pico/core/permission-profile";
import {
  classifyToolPermission,
  evaluateToolPermission,
  permissionReasonForCategory,
  type ToolPermissionCategory,
} from "@pico/core/tool-permission-policy";
import { isPlanProviderTool } from "@pico/pico-host/agent-engine";
import {
  globalApprovalManager,
  type ApprovalManager,
  type ApprovalNotifier,
} from "@pico/pico-host/global-approval-manager";
import type { HookService } from "@pico/pico-host/hooks/service";
import { currentRuntimeRun } from "@pico/pico-host/product-runtime-run";
import {
  setSessionAdditionalDirectories,
  setSessionPermissionMode,
  type SessionSettings,
} from "@pico/pico-host/config/session-settings";
import {
  bypassImmuneSafetyPath,
  globalSessionPermissionGrants,
  permissionScopeForCall,
  type PermissionRuntimeSettings,
} from "@pico/pico-host/session-permissions";
import type { MiddlewareFunc } from "@pico/pico-host/tool-registry-contract";
import { hasExplicitNetworkIntent } from "@pico/pico-host/workspace-sandbox";
import {
  WorkspaceRoots,
  workspaceAccessesFromCall,
  type WorkspaceAccess,
} from "@pico/pico-host/workspace-roots";
import { analyzeHardlineCommand, type HardlineReasonKind } from "@pico/runtime/approval-policy";
import { bashCommandFromArgs } from "@pico/runtime/bash-paths";
import { initializeBashParser } from "@pico/runtime/bash-hardline";
import { hostShellDialect } from "@pico/runtime/host-shell";
import { isMcpToolName } from "@pico/runtime-host/mcp-protocol";
import {
  captureApprovedWriteFileCommitState,
  readApprovedWriteFileSnapshot,
  sameApprovedWriteFileSnapshot,
  type ApprovedFileReadChunk,
  type ApprovedWriteFileState,
} from "./atomic-workspace-file.js";
import { computeApprovalDiff } from "./approval-diff.js";
import { generateSimpleDiff } from "./edit-file-tool.js";
import { safeResolve } from "./file-tool-helpers.js";
import { isResearchToolAllowed } from "./research-mode.js";
import { applySessionPermissionScope } from "./session-permission-scope.js";

export type RuntimePolicyDenialReasonKind =
  | "plan_mode"
  | HardlineReasonKind
  | "policy_denied"
  | "hook_denied"
  | "approval_denied";

export interface RuntimePolicyDenial {
  readonly source: "safety" | "permission";
  readonly code: "plan_mode" | "hardline" | "policy" | "hook" | "approval";
  readonly reasonKind: RuntimePolicyDenialReasonKind;
  readonly toolName: string;
}

async function computeHostApprovalDiff(
  toolName: string,
  args: string,
  workDir: string,
  workspaceRoots?: WorkspaceRoots,
  signal?: AbortSignal,
  readChunk?: ApprovedFileReadChunk,
): Promise<string | undefined> {
  const toolPort = {
    generateSimpleDiff,
    safeResolve,
    readFileSnapshot: async (path: string, readSignal?: AbortSignal) =>
      (
        await readApprovedWriteFileSnapshot(path, {
          ...(readSignal ? { signal: readSignal } : {}),
          ...(readChunk ? { readChunk } : {}),
        })
      ).content ?? "",
  };
  return computeApprovalDiff(toolName, args, workDir, workspaceRoots, toolPort, signal);
}

export function buildApprovalMiddleware(
  notifier: ApprovalNotifier,
  workDir: string,
  signal?: AbortSignal,
  approvalManager: ApprovalManager = globalApprovalManager,
  settings?: Pick<SessionSettings, "sessionId" | "collaborationMode" | "permissionMode"> &
    Partial<Pick<SessionSettings, "additionalDirectories">>,
  workspaceRoots?: WorkspaceRoots,
  picoHome?: string,
): MiddlewareFunc {
  const safety = buildForegroundSafetyMiddleware(workDir, settings, workspaceRoots);
  const permission = buildPermissionMiddleware(
    notifier,
    workDir,
    signal,
    approvalManager,
    settings,
    workspaceRoots,
    undefined,
    picoHome,
  );
  return async (call, context) => {
    const safetyResult = await safety(call);
    return safetyResult.allowed ? permission(safetyResult.call ?? call, context) : safetyResult;
  };
}

/** Hardline / Plan / Trust 属于不可审批绕过的前置安全门。 */
export function buildForegroundSafetyMiddleware(
  workDir: string,
  settings?: Pick<SessionSettings, "collaborationMode">,
  workspaceRoots?: WorkspaceRoots,
  denialSink?: (event: RuntimePolicyDenial) => void,
  collaborationMode?: () => "agent" | "plan" | "research",
): MiddlewareFunc {
  return async (call) => {
    const mode = collaborationMode?.() ?? settings?.collaborationMode ?? "agent";
    const planModeDenial = await planModeDenialReason(call, mode, workDir, workspaceRoots);
    if (planModeDenial !== undefined) {
      denialSink?.({
        source: "safety",
        code: "plan_mode",
        reasonKind: "plan_mode",
        toolName: call.name,
      });
      return {
        allowed: false,
        reason: planModeDenial,
      };
    }
    if (call.name === "bash" && hostShellDialect() === "bash") {
      await initializeBashParser();
    }
    const hardline = analyzeHardlineCommand(call.name, call.arguments, workDir);
    if (hardline.kind === "deny") {
      const hardlineReasonKind = hardline.reasonKind ?? "unknown_hardline";
      denialSink?.({
        source: "safety",
        code: "hardline",
        reasonKind: hardlineReasonKind,
        toolName: call.name,
      });
      return {
        allowed: false,
        reason: hardlineDenialReason(hardlineReasonKind),
      };
    }
    return { allowed: true };
  };
}

function hardlineDenialReason(reasonKind: HardlineReasonKind): string {
  const prefix = "Hardline 高危命令不可审批绕过,系统直接拒绝。";
  switch (reasonKind) {
    case "protected_redirect":
      return `${prefix} 请改用 write_file/edit_file 在工作区内写入，且不要通过 Bash 重定向写入受保护目标。`;
    case "dynamic_executable":
      return `${prefix} 请使用字面量可执行文件及字面量 argv 直接调用，且不要使用变量、eval 或间接 shell 启动。`;
    case "protected_destination":
      return `${prefix} 请将写入、安装或权限变更目标改为工作区内的本地前缀（例如 ./.local），且不要修改受保护目录。`;
    default:
      return prefix;
  }
}

/** PreToolUse 通过后的交互权限链；只在确实需要审批时发 PermissionRequest。 */
export function buildPermissionMiddleware(
  notifier: ApprovalNotifier,
  workDir: string,
  signal?: AbortSignal,
  approvalManager: ApprovalManager = globalApprovalManager,
  settings?: Pick<SessionSettings, "sessionId" | "permissionMode"> &
    Partial<Pick<SessionSettings, "additionalDirectories">>,
  workspaceRoots?: WorkspaceRoots,
  hookService?: HookService,
  picoHome?: string,
  denialSink?: (event: RuntimePolicyDenial) => void,
  permissionMode?: () => RuntimePermissionMode,
  options: {
    onSessionPolicyChanged?: () => Promise<void>;
    /** Persist read scopes before projecting them into the live file/process boundary. */
    onApprovedReadDirectories?: (directories: readonly string[]) => Promise<void>;
    onOneShotMcpAuthorization?: (
      call: ToolCall,
      externalDirectories: readonly string[],
    ) => Promise<void>;
    onApprovedProcessNetwork?: (call: ToolCall, scope: "session" | "once") => Promise<void>;
    allowSessionGrants?: boolean;
    /** Hard ceiling for a configured child; human approval cannot widen it. */
    executionBoundaryCeiling?: ExecutionBoundary;
    getToolPermissionCategory?: (name: string) => ToolPermissionCategory;
    readApprovalFileChunk?: ApprovedFileReadChunk;
  } = {},
): MiddlewareFunc {
  return async (call, context) => {
    const mode = permissionMode?.() ?? settings?.permissionMode ?? "ask";
    const sessionId = settings?.sessionId ?? "cli";
    const workspaceAccesses = workspaceAccessesFromCall(call);
    const childCeilingDenial = configuredChildCeilingDenial(
      call,
      workspaceAccesses,
      options.executionBoundaryCeiling,
      workDir,
      workspaceRoots,
    );
    if (childCeilingDenial) {
      denialSink?.({
        source: "permission",
        code: "policy",
        reasonKind: "policy_denied",
        toolName: call.name,
      });
      return {
        allowed: false,
        reason: childCeilingDenial,
        denialSource: "permission",
      };
    }

    // 完全访问全程跳过人工审批：Hook ask/defer 也不能将它降级。
    // Hardline、Plan 和 Hook deny 依然位于审批链之前，命中时会直接拒绝。
    // 普通工具不施加工作区、网络或
    // 敏感写沙箱。直接文件工具仍需给自身的 WorkspaceRoots 一次性通行证；
    // worker 使用独立 registry/worktree，继续保留显式沙箱隔离。
    if (mode === "full-access") {
      if (workspaceRoots) {
        for (const access of workspaceAccesses) workspaceRoots.authorizeOnce(access.path);
      }
      return { allowed: true, reason: "完全访问权限跳过人工审批" };
    }

    const permissionCategory = classifyToolPermission(call, options.getToolPermissionCategory);
    const policyDecision = evaluateToolPermission(mode, permissionCategory);
    if (policyDecision.kind === "deny") {
      denialSink?.({
        source: "permission",
        code: "policy",
        reasonKind: "policy_denied",
        toolName: call.name,
      });
      return {
        allowed: false,
        reason: policyDecision.reason,
        denialSource: "permission",
      };
    }

    const externalAccesses = workspaceRoots
      ? workspaceAccesses.filter(
          (access) => !workspaceRoots.isAllowedPath(access.path, access.access),
        )
      : [];
    const externalDirectories = workspaceRoots
      ? await externalAuthorizationDirectories(externalAccesses, workspaceRoots)
      : [];
    const safetyPath = bypassImmuneSafetyPath(call, workDir, workspaceRoots);
    const allowSessionGrants = options.allowSessionGrants !== false;
    const hasSessionGrant =
      allowSessionGrants &&
      globalSessionPermissionGrants.allows(sessionId, call, workDir, workspaceRoots, picoHome);
    const hasExplicitSafetyGrant =
      allowSessionGrants &&
      globalSessionPermissionGrants.allowsSafetyOverride(
        sessionId,
        call,
        workDir,
        workspaceRoots,
        picoHome,
      );

    if (
      context?.forceApproval !== true &&
      hasSessionGrant &&
      externalDirectories.length === 0 &&
      (safetyPath === undefined || hasExplicitSafetyGrant)
    ) {
      return { allowed: true, reason: "本会话结构化权限规则放行" };
    }

    // ToolCategory 只选择审批策略与理由；真实能力仍由 workspace/process sandbox 执行。
    // Bash 分类器永远至少返回 shell_unsafe，因此漏掉危险语法不会造成自动放行。
    const needsApproval =
      context?.forceApproval === true ||
      safetyPath !== undefined ||
      externalDirectories.length > 0 ||
      policyDecision.kind === "prompt";
    if (!needsApproval) return { allowed: true, reason: `${mode} 模式自动放行` };

    const approvalReason = permissionApprovalReason({
      forceApproval: context?.forceApproval === true,
      safetyPath,
      externalDirectories,
      permissionCategory,
      policyReason: policyDecision.kind === "prompt" ? policyDecision.reason : undefined,
    });

    if (hookService) {
      const hookDecision = await hookService.dispatch(
        "PermissionRequest",
        {
          tool_name: call.name,
          tool_input: parseHookToolInput(call.arguments),
          tool_call_id: call.id,
          reason: approvalReason,
        },
        signal ? { signal } : {},
      );
      if (hookDecision.decision === "deny") {
        denialSink?.({
          source: "permission",
          code: "hook",
          reasonKind: "hook_denied",
          toolName: call.name,
        });
        return {
          allowed: false,
          reason: hookDecision.reason ?? "PermissionRequest hook 拒绝了该工具调用。",
          denialSource: "hook",
        };
      }
    }

    const externalScope =
      externalDirectories.length > 0
        ? permissionScopeForCall(call, {
            externalDirectories,
            autoEditsAlreadyEnabled: mode === "auto",
          })
        : undefined;
    const scope = permissionScopeForCall(call, {
      ...(safetyPath !== undefined
        ? { safetyPath }
        : externalDirectories.length > 0
          ? { externalDirectories }
          : {}),
      autoEditsAlreadyEnabled: mode === "auto",
    });
    let approvalDiff: string | undefined;
    let approvedWriteFileState: ApprovedWriteFileState | undefined;
    if (call.name === "write_file" && workspaceRoots) {
      const input = JSON.parse(call.arguments) as { path?: unknown };
      if (typeof input.path !== "string" || input.path.length === 0) {
        throw new Error("write_file 审批缺少有效目标路径");
      }
      const targetPath = workspaceRoots.resolveUnchecked(input.path);
      const approvedSnapshot = await captureApprovedWriteFileCommitState(
        targetPath,
        signal,
        options.readApprovalFileChunk,
      );
      approvalDiff = await computeHostApprovalDiff(
        call.name,
        call.arguments,
        workDir,
        workspaceRoots,
        signal,
        options.readApprovalFileChunk,
      );
      const previewSnapshot = await captureApprovedWriteFileCommitState(
        targetPath,
        signal,
        options.readApprovalFileChunk,
      );
      if (!sameApprovedWriteFileSnapshot(approvedSnapshot.snapshot, previewSnapshot.snapshot)) {
        throw new Error("生成 write_file 审批预览期间目标已变化，请重新提交工具调用");
      }
      approvedWriteFileState = {
        toolCallId: call.id,
        argumentsJson: call.arguments,
        targetPath,
        snapshot: approvedSnapshot.snapshot,
      };
    } else {
      approvalDiff = await computeHostApprovalDiff(
        call.name,
        call.arguments,
        workDir,
        workspaceRoots,
        signal,
        options.readApprovalFileChunk,
      );
    }
    const approvalId = `approval_${randomUUID()}`;
    const runtimeRun = currentRuntimeRun();
    let runtimeApprovalRecorded = false;
    if (runtimeRun) {
      await runtimeRun.recordApprovalRequested(approvalId, call.id, call.name);
      runtimeApprovalRecorded = true;
    }
    let result;
    try {
      result = await approvalManager.waitForApproval(
        approvalId,
        call.name,
        call.arguments,
        notifier,
        approvalDiff,
        signal,
        { sessionScope: scope, providerCallId: call.id, reason: approvalReason },
      );
    } catch (error) {
      if (runtimeApprovalRecorded) {
        await runtimeRun!.recordApprovalSettled(approvalId, "rejected");
      }
      throw error;
    }
    if (runtimeApprovalRecorded) {
      await runtimeRun!.recordApprovalSettled(approvalId, result.allowed ? "approved" : "rejected");
    }
    if (!result.allowed) {
      denialSink?.({
        source: "permission",
        code: "approval",
        reasonKind: "approval_denied",
        toolName: call.name,
      });
    }
    if (!result.allowed || !workspaceRoots || !settings) {
      return result.allowed
        ? { ...result, ...(approvedWriteFileState ? { approvedWriteFileState } : {}) }
        : { ...result, denialSource: "human" };
    }

    if (callRequiresProcessNetwork(call)) {
      try {
        await options.onApprovedProcessNetwork?.(
          call,
          result.allowForSession && allowSessionGrants ? "session" : "once",
        );
      } catch (error) {
        return {
          allowed: false,
          reason: `联网系统准备失败：${error instanceof Error ? error.message : String(error)}`,
          denialSource: "permission",
        };
      }
    }

    if (result.allowForSession && allowSessionGrants) {
      if (callRequiresProcessNetwork(call)) {
        globalSessionPermissionGrants.addNetwork(sessionId, workDir, picoHome);
      }
      if (scope.type === "directories" && scope.access === "read") {
        await options.onApprovedReadDirectories?.(scope.directories);
      }
      await applySessionPermissionScope(scope, {
        sessionId,
        workDir,
        settings: settings as PermissionRuntimeSettings,
        workspaceRoots,
        grants: globalSessionPermissionGrants,
        settingsPort: {
          additionalDirectories: (target) => target.additionalDirectories,
          setAdditionalDirectories: (target, directories) =>
            setSessionAdditionalDirectories(target as SessionSettings, directories),
          enableAutoEdits: (target) => setSessionPermissionMode(target as SessionSettings, "auto"),
        },
        ...(picoHome !== undefined ? { picoHome } : {}),
      });
      if (safetyPath !== undefined && externalScope?.type === "directories") {
        if (externalScope.access === "read") {
          await options.onApprovedReadDirectories?.(externalScope.directories);
        }
        await applySessionPermissionScope(
          { ...externalScope, enableAutoEdits: false },
          {
            sessionId,
            workDir,
            settings: settings as PermissionRuntimeSettings,
            workspaceRoots,
            grants: globalSessionPermissionGrants,
            settingsPort: {
              additionalDirectories: (target) => target.additionalDirectories,
              setAdditionalDirectories: (target, directories) =>
                setSessionAdditionalDirectories(target as SessionSettings, directories),
              enableAutoEdits: (target) =>
                setSessionPermissionMode(target as SessionSettings, "auto"),
            },
            ...(picoHome !== undefined ? { picoHome } : {}),
          },
        );
      }
      await options.onSessionPolicyChanged?.();
    } else {
      for (const directory of externalDirectories) workspaceRoots.authorizeOnce(directory);
      if (call.name === "bash" && callRequiresProcessNetwork(call)) {
        globalSessionPermissionGrants.authorizeNetworkOnce(sessionId, workDir, call.id, picoHome);
      }
      if (isMcpToolName(call.name)) {
        await options.onOneShotMcpAuthorization?.(call, externalDirectories);
      }
    }
    return result.allowed && approvedWriteFileState
      ? { ...result, approvedWriteFileState }
      : result;
  };
}

function configuredChildCeilingDenial(
  call: ToolCall,
  accesses: WorkspaceAccess[],
  ceiling: ExecutionBoundary | undefined,
  workDir: string,
  workspaceRoots?: WorkspaceRoots,
): string | undefined {
  if (!ceiling || ceiling.kind === "bypass") return undefined;
  if (ceiling.kind !== "managed") {
    return "配置型子任务的 execution boundary 不允许本地工具执行。";
  }
  if (callRequiresNetworkAuthority(call) && ceiling.profile.network.kind !== "enabled") {
    return "配置型子任务请求的网络能力超出父任务 execution boundary，已直接拒绝。";
  }
  const context = {
    root: workDir,
    workspaceRoots: workspaceRoots?.list() ?? [workDir],
    tmpdir: tmpdir(),
    slashTmp: "/tmp",
  };
  for (const access of accesses) {
    let path: string;
    try {
      path = workspaceRoots?.resolveUnchecked(access.path) ?? resolve(workDir, access.path);
    } catch {
      return "配置型子任务请求的文件路径无法安全解析，已直接拒绝。";
    }
    const allowed =
      access.access === "write"
        ? canWritePath(ceiling.profile, path, context)
        : canReadPath(ceiling.profile, path, context);
    if (!allowed) {
      return "配置型子任务请求的文件能力超出父任务 execution boundary，已直接拒绝。";
    }
  }
  return undefined;
}

function callRequiresProcessNetwork(call: Pick<ToolCall, "name" | "arguments">): boolean {
  if (isMcpToolName(call.name)) return true;
  if (call.name !== "bash") return false;
  const command = bashCommandFromArgs(call.arguments);
  return command !== undefined && hasExplicitNetworkIntent(command);
}

function callRequiresNetworkAuthority(call: Pick<ToolCall, "name" | "arguments">): boolean {
  return (
    call.name === "fetch_url" || call.name === "web_search" || callRequiresProcessNetwork(call)
  );
}

export function parseHookToolInput(argumentsJson: string): unknown {
  try {
    return JSON.parse(argumentsJson) as unknown;
  } catch {
    return {};
  }
}

async function externalAuthorizationDirectories(
  accesses: WorkspaceAccess[],
  workspaceRoots: WorkspaceRoots,
): Promise<string[]> {
  const directories = await Promise.all(
    accesses
      .filter((access) => !workspaceRoots.isAllowedPath(access.path, access.access))
      .map((access) => workspaceRoots.authorizationDirectoryForPath(access.path)),
  );
  return [...new Set(directories)];
}

async function planModeDenialReason(
  call: { name: string; arguments: string },
  mode: "agent" | "plan" | "research",
  workDir: string,
  workspaceRoots?: WorkspaceRoots,
): Promise<string | undefined> {
  if (mode === "research") {
    if (!isResearchToolAllowed(call.name))
      return `Research Mode 守卫：工具 ${call.name} 不在只读研究白名单中。`;
    if (
      ["read_file", "grep", "glob"].includes(call.name) &&
      bypassImmuneSafetyPath(call, workDir, workspaceRoots) !== undefined
    )
      return "Research Mode 守卫：不能读取密钥与凭据文件。";
    return undefined;
  }
  if (mode !== "plan") return undefined;
  if (!isPlanProviderTool(call.name)) {
    return `Plan Mode 守卫：工具 ${call.name} 不在显式只读白名单中。`;
  }
  if (
    (call.name === "read_file" || call.name === "grep" || call.name === "glob") &&
    bypassImmuneSafetyPath(call, workDir, workspaceRoots) !== undefined
  ) {
    return "Plan Mode 守卫：密钥与凭据文件不属于计划阶段的可读边界。";
  }
  return undefined;
}

function permissionApprovalReason(input: {
  readonly forceApproval: boolean;
  readonly safetyPath: string | undefined;
  readonly externalDirectories: readonly string[];
  readonly permissionCategory: ToolPermissionCategory;
  readonly policyReason: string | undefined;
}): string {
  if (input.forceApproval) return "Hook 或宿主策略要求人工批准";
  if (input.safetyPath !== undefined) return `操作涉及敏感或控制面路径 ${input.safetyPath}`;
  if (input.externalDirectories.length > 0) {
    return `操作超出当前工作区：${input.externalDirectories.join(", ")}`;
  }
  return input.policyReason ?? permissionReasonForCategory(input.permissionCategory);
}

/** A headless runtime settles the same manager it asked, so it never waits for absent UI. */
export function buildFailClosedApprovalNotifier(
  approvalManager: ApprovalManager,
): ApprovalNotifier {
  return (notice) => {
    queueMicrotask(() => {
      approvalManager.resolveApproval(
        notice.taskId,
        false,
        "当前 Runtime Host 未提供审批交互，已安全拒绝。",
      );
    });
  };
}
