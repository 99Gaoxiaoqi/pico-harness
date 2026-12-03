import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

/**
 * GOV-25 phase 2：DesktopRuntimeService 只保留路由/生命周期/能力检查；
 * Session 目录、队列、会话设置、transcript subscription、approval/plan/prompt
 * 响应、send/revise 请求准入与 Run 执行链、goal 续跑准入/恢复归各自域模块所有。
 *
 * 旧实现把上述方法体放在 god service 内（5,948 行）；回涨或把方法体搬回
 * service 时此测试失败。
 */

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const hostSource = resolve(repositoryRoot, "packages/pico-host/src");
const servicePath = resolve(hostSource, "desktop-runtime-service.ts");
const SERVICE_LINE_BUDGET = 2_540;

test("desktop-runtime-service 保持拆分后的行数预算", async () => {
  const source = await readFile(servicePath, "utf8");
  const lineCount = source.split(/\r?\n/u).length;
  assert.ok(
    lineCount <= SERVICE_LINE_BUDGET,
    `desktop-runtime-service 现有 ${lineCount} 行，超过预算 ${SERVICE_LINE_BUDGET}；请把新增域方法下沉到 desktop-session-* / desktop-transcript-* 模块`,
  );
});

test("service 不再承载已迁出的域方法实现", async () => {
  const source = await readFile(servicePath, "utf8");
  for (const method of [
    "listSessions",
    "getSession",
    "createSession",
    "setSessionArchived",
    "setSessionPinned",
    "deleteSession",
    "renameSession",
    "forkSession",
    "updateQueuedInput",
    "removeQueuedInput",
    "reorderQueuedInputs",
    "moveQueuedInputToNext",
    "steerQueuedInput",
    "getRuntimeSessionSettings",
    "updateRuntimeSessionSettings",
    "persistRuntimeNotification",
    "getUsage",
    "listChanges",
    "getChangeDiff",
    "reviewChanges",
    "applyChanges",
    "listRewindPoints",
    "previewRewind",
    "listRewindFileChanges",
    "restoreRewindFile",
    "manageHooks",
    "manageOperations",
    "managePlugins",
    "getGoal",
    "controlGoal",
    "evaluateGoalForSession",
    "compactSession",
    "sendSession",
    "reviseSession",
    "cancelRun",
    "resolveRuntimeUserInput",
    "startSessionRun",
    "commitSessionInputOnce",
    "ensureSessionForMessage",
    "findActiveSessionRun",
    "findActiveWorkspaceRun",
    "withGoalSession",
    "publishGoalChanged",
    "admitGoalContinuation",
    "admitGoalContinuationOnce",
    "reconcileGoalContinuations",
    "querySessionTasks",
    "commandSessionTasks",
    "querySessionResearch",
    "querySessionArtifacts",
    "commandSessionArtifacts",
    "querySessionExecutionSummary",
    "querySessionExecution",
    "querySessionTrace",
    "querySessionGraph",
    "stopSessionGraph",
    "retrySessionGraphWake",
  ]) {
    assert.doesNotMatch(
      source,
      new RegExp(`private (async )?${method}\\(`, "u"),
      `${method} 应由域模块实现，service 只转发`,
    );
  }
  assert.doesNotMatch(source, /"approval\.respond":/u);
  assert.doesNotMatch(source, /"plan\.respond":/u);
  assert.doesNotMatch(source, /"prompt\.respond":/u);
  assert.doesNotMatch(
    source,
    /^function goalRunCompletion\(/mu,
    "goalRunCompletion 应归 desktop-goal-continuation-service 所有",
  );
});

test("service 组合域模块，域模块导出对应实现", async () => {
  const source = await readFile(servicePath, "utf8");
  for (const composition of [
    "new DesktopSessionCatalogService",
    "new DesktopSessionQueueService",
    "new DesktopSessionSettingsService",
    "new DesktopWorkbarQueryService",
    "new DesktopUsageService",
    "new DesktopReviewQueryService",
    "new DesktopAdminRequestService",
    "new DesktopGoalRequestService",
    "new DesktopCompactionService",
    "new DesktopRunRequestService",
    "new DesktopRunExecutionService",
    "new DesktopGoalContinuationService",
    "new DesktopTranscriptSubscriptionService",
    "createDesktopInteractionRequestHandlers",
  ]) {
    assert.match(source, new RegExp(composition.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  }

  const modules: [string, RegExp][] = [
    ["desktop-session-catalog-service.ts", /export class DesktopSessionCatalogService/u],
    ["desktop-session-queue-service.ts", /export class DesktopSessionQueueService/u],
    ["desktop-session-settings-service.ts", /export class DesktopSessionSettingsService/u],
    ["desktop-workbar-query-service.ts", /export class DesktopWorkbarQueryService/u],
    ["desktop-usage-service.ts", /export class DesktopUsageService/u],
    ["desktop-review-query-service.ts", /export class DesktopReviewQueryService/u],
    ["desktop-admin-request-service.ts", /export class DesktopAdminRequestService/u],
    ["desktop-goal-request-service.ts", /export class DesktopGoalRequestService/u],
    ["desktop-compaction-service.ts", /export class DesktopCompactionService/u],
    ["desktop-run-request-service.ts", /export class DesktopRunRequestService/u],
    ["desktop-run-execution-service.ts", /export class DesktopRunExecutionService/u],
    ["desktop-goal-continuation-service.ts", /export class DesktopGoalContinuationService/u],
    [
      "desktop-transcript-subscription-service.ts",
      /export class DesktopTranscriptSubscriptionService/u,
    ],
    [
      "desktop-interaction-request-handlers.ts",
      /export function createDesktopInteractionRequestHandlers/u,
    ],
  ];
  for (const [file, pattern] of modules) {
    const moduleSource = await readFile(resolve(hostSource, file), "utf8");
    assert.match(moduleSource, pattern, `${file} 应导出域实现`);
  }
});
