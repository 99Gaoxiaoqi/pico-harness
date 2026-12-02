import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import type { JsonObject, JsonValue } from "@pico/protocol";
import { SqliteRuntimeControlStore } from "@pico/storage/sqlite/sqlite-runtime-control-store";
import { SqliteRuntimeEventStore } from "@pico/storage/sqlite/sqlite-runtime-event-store";
import { resolvePicoPaths } from "@pico/storage/pico-paths";
import { summarizeCacheEffectiveness } from "@pico/runtime/cache-effectiveness";
import type { ProviderCallRecord, UsageLedgerTotals } from "@pico/storage/runtime-control-types";
import { buildUsageDashboard, type UsageDashboardInput } from "./usage-dashboard.js";
import { usagePricing } from "./usage-pricing.js";
import { MODEL_PRICING } from "./catalog-pricing.js";
import { errorMessage } from "@pico/core/errors";
import { logger } from "./logger.js";
import { toJsonValue } from "./desktop-protocol-values.js";
import type { UserConfigSnapshot } from "./config/user-config-store.js";

/**
 * Usage reporting only needs trusted-workspace resolution and read access to the
 * provider call ledger; it never participates in Session/Run lifecycle.
 */
export interface DesktopUsageContext {
  readonly picoHome: string;
  readonly requireTrustedWorkspace: (workspacePath: string) => Promise<string>;
  readonly listRegisteredWorkspaces: () => Promise<readonly string[]>;
  readonly isTrusted: (workspacePath: string) => Promise<boolean>;
  readonly readUserConfig: () => Promise<UserConfigSnapshot>;
}

export class DesktopUsageService {
  constructor(private readonly context: DesktopUsageContext) {}

  async getUsage(params: {
    readonly workspacePath?: string;
    readonly sessionId?: string;
    readonly from?: number;
    readonly to?: number;
  }): Promise<JsonValue> {
    const from = optionalTimestamp(params.from, "from");
    const to = optionalTimestamp(params.to, "to");
    if (from !== undefined && to !== undefined && from > to) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.INVALID_PARAMS,
        "usage.get 的 from 不能晚于 to",
      );
    }
    if (params.sessionId && !params.workspacePath) {
      throw new RuntimeProtocolError(
        RUNTIME_ERROR_CODES.INVALID_PARAMS,
        "按会话查询用量时必须指定 workspacePath",
      );
    }
    const workspacePaths = params.workspacePath
      ? [await this.context.requireTrustedWorkspace(params.workspacePath)]
      : await this.context.listRegisteredWorkspaces();
    const allCalls: ProviderCallRecord[] = [];
    const workspaces: JsonValue[] = [];
    const unavailableWorkspaces: { workspacePath: string; error: string }[] = [];
    const sources: Array<UsageDashboardInput["sources"][number]> = [];
    for (const workspacePath of workspacePaths) {
      let store: SqliteRuntimeControlStore | undefined;
      try {
        if (!params.workspacePath && !(await this.context.isTrusted(workspacePath))) {
          unavailableWorkspaces.push({ workspacePath, error: "项目尚未信任" });
          continue;
        }
        store = new SqliteRuntimeControlStore({
          storageRoot: resolvePicoPaths(workspacePath, {
            picoHome: this.context.picoHome,
          }).workspace.root,
        });
        const filter = params.sessionId ? { sessionId: params.sessionId } : {};
        const calls = store
          .listAccountingProviderCalls(filter)
          .filter(
            (record) =>
              (from === undefined || record.createdAt >= from) &&
              (to === undefined || record.createdAt <= to),
          );
        sources.push({ workspacePath, storageRoot: store.storageRoot, calls });
        allCalls.push(...calls);
        workspaces.push(
          toJsonValue({
            workspacePath,
            ...summarizeUsageRecords(calls),
          }),
        );
      } catch (error) {
        if (params.workspacePath) throw error;
        unavailableWorkspaces.push({
          workspacePath,
          error: errorMessage(error),
        });
      } finally {
        store?.close();
      }
    }
    const summary = summarizeUsageRecords(allCalls);
    const userConfig = await this.context.readUserConfig();
    const pricing = usagePricing(userConfig.config.providers, MODEL_PRICING);
    const dashboard = await buildUsageDashboard({
      createRuntimeEventReader: (storageRoot) =>
        new SqliteRuntimeEventStore({ warningLogger: logger, storageRoot }),
      sources,
      pricing,
      unavailableWorkspaces,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
    });
    return toJsonValue({
      usage: {
        scope: params.workspacePath ? (params.sessionId ? "session" : "workspace") : "all",
        ...(params.workspacePath ? { workspacePath: workspacePaths[0] } : {}),
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(to !== undefined ? { to } : {}),
        ...summary,
        cache: summarizeCacheEffectiveness(allCalls),
        details: dashboard,
        workspaces,
        ...(unavailableWorkspaces.length > 0 ? { unavailableWorkspaces } : {}),
        rangeAccuracy: "provider_calls_only",
      },
    });
  }
}

function optionalTimestamp(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RuntimeProtocolError(
      RUNTIME_ERROR_CODES.INVALID_PARAMS,
      `${name} 必须是非负整数毫秒时间戳`,
    );
  }
  return value;
}

function summarizeUsageRecords(calls: readonly ProviderCallRecord[]): JsonObject {
  const providerCalls = sumUsage(calls);
  const total = providerCalls;
  let usageReportCount = 0;
  let reasoningTokens = 0;
  let estimatedCostCallCount = 0;
  let includedCostCallCount = 0;
  let unknownCostCallCount = 0;
  for (const call of calls) {
    const reported = call.reported ?? {};
    const fields = reported["reportedFields"];
    if (
      reported["usageMetadata"] === "reported" &&
      (!Array.isArray(fields) || (fields.includes("prompt") && fields.includes("completion")))
    )
      usageReportCount += 1;
    const reasoning = reported["reasoningTokens"];
    if (typeof reasoning === "number" && Number.isFinite(reasoning) && reasoning >= 0) {
      reasoningTokens += reasoning;
    }
    if (reported["costStatus"] === "estimated") estimatedCostCallCount += 1;
    else if (reported["costStatus"] === "included") includedCostCallCount += 1;
    else unknownCostCallCount += 1;
  }
  const unknownCostRecordCount = unknownCostCallCount;
  const pricedKinds = Number(estimatedCostCallCount > 0) + Number(includedCostCallCount > 0);
  const costStatus =
    calls.length === 0
      ? "none"
      : unknownCostRecordCount > 0 || pricedKinds > 1
        ? estimatedCostCallCount > 0 || includedCostCallCount > 0
          ? "partial"
          : "unknown"
        : estimatedCostCallCount > 0
          ? "estimated"
          : "included";
  return {
    providerCallCount: calls.length,
    usageReportCount,
    providerCalls: { ...providerCalls },
    total: {
      ...total,
      costCNY: total.cost,
      totalTokens:
        total.inputTokens + total.cacheReadTokens + total.cacheWriteTokens + total.outputTokens,
      reasoningTokens,
    },
    currency: "CNY",
    costStatus,
    estimatedCostCallCount,
    includedCostCallCount,
    unknownCostRecordCount,
  };
}

function sumUsage(records: readonly ProviderCallRecord[]): UsageLedgerTotals {
  return records.reduce<UsageLedgerTotals>(
    (total, record) => ({
      inputTokens: total.inputTokens + record.inputTokens,
      outputTokens: total.outputTokens + record.outputTokens,
      cacheReadTokens: total.cacheReadTokens + record.cacheReadTokens,
      cacheWriteTokens: total.cacheWriteTokens + record.cacheWriteTokens,
      cost: total.cost + record.cost,
    }),
    { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 },
  );
}
