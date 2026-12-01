/// <reference lib="dom" />

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseStrictRuntimeParams } from "../../../packages/protocol/src/index.js";

test("模型设置只保留当前全局设置路由", async () => {
  const source = await rendererSource("App.tsx");
  assert.match(source, /path="settings\/models" element=\{<ProviderPageRoute \/>\}/u);
  assert.doesNotMatch(source, /path="providers"|LegacySurfaceRedirect/u);
  assert.doesNotMatch(source, /resourceNav/u);

  const providerRouteStart = source.indexOf('<Route path="settings/models"');
  const nextRouteStart = source.indexOf("<Route", providerRouteStart + 1);
  assert.ok(providerRouteStart >= 0 && nextRouteStart > providerRouteStart);
  assert.doesNotMatch(source.slice(providerRouteStart, nextRouteStart), /WorkspaceRoute/u);
});

test("全局 Provider 加载与工作区 effective config 保持独立", async () => {
  const providerSource = await rendererSource("useProviderActions.ts");
  const catalogSource = await rendererSource("useSessionCatalog.ts");
  const connectionSource = await rendererSource("useRuntimeConnection.ts");
  const globalLoader = sourceSection(
    providerSource,
    "const loadGlobalProviderConfig",
    "const actions = useMemo<ProviderActions>",
  );
  const workspaceLoader = sourceSection(
    catalogSource,
    "const loadWorkspace = useCallback",
    "const loadConversation",
  );
  const providerProjection = await rendererSource("runtime-projections/configuration.ts");
  const providerParser = sourceSection(
    providerProjection,
    "function parseProviderConfig",
    "function parseCatalogAgents",
  );
  const workspaceMerge = sourceSection(
    catalogSource,
    "function mergeLoadedData",
    "type UsageRefreshEntry",
  );
  const bootstrap = sourceSection(connectionSource, "const bootstrap", "useEffect(() =>");
  const focusRefresh = sourceSection(
    connectionSource,
    "const refreshOnFocus",
    'window.addEventListener("focus"',
  );

  assert.match(globalLoader, /"provider\.list", \{\}/u);
  assert.match(globalLoader, /"config\.user\.get", \{\}/u);
  assert.doesNotMatch(globalLoader, /config\.effective\.get|workspacePath/u);
  assert.doesNotMatch(
    workspaceLoader,
    /provider\.list|config\.user\.get|config\.providers|legacyProviders/u,
  );
  assert.doesNotMatch(workspaceLoader, /providerConfig:/u);
  assert.match(workspaceLoader, /config\.effective\.get/u);
  assert.match(
    workspaceLoader,
    /switchingWorkspace[\s\S]+modelRoutes: \[\]/u,
    "切换工作区时必须先清空上一工作区的模型路由",
  );
  assert.doesNotMatch(workspaceMerge, /providerConfig:/u);
  assert.doesNotMatch(workspaceMerge, /legacyProviders|providerResult/u);
  assert.match(
    workspaceMerge,
    /modelRoutes:[\s\S]+results\.effectiveConfig[\s\S]+parseModelRoutes[\s\S]+base\.modelRoutes/u,
  );
  assert.match(providerParser, /results\.providerRegistry/u);
  assert.match(providerParser, /results\.userConfig/u);
  assert.match(providerParser, /providers: registryProviders\.map\(parseProviderProfile\)/u);
  assert.doesNotMatch(providerParser, /effectiveConfig|effectiveProviders/u);
  assert.match(bootstrap, /loadGlobalProviderConfig\(bridge\)/u);
  assert.match(focusRefresh, /loadGlobalProviderConfig\(bridge\)/u);

  for (const [start, end] of [
    ["async upsertProvider", "async deleteProvider"],
    ["async deleteProvider", "async setDefaultModelRoute"],
    ["async setDefaultModelRoute", "async setProviderCredential"],
    ["async setProviderCredential", "async deleteProviderCredential"],
    ["async deleteProviderCredential", undefined],
  ] as const) {
    const action = end
      ? sourceSection(providerSource, start, end)
      : providerSource.slice(providerSource.indexOf(start));
    assert.match(action, /await loadGlobalProviderConfig\(bridge\)/u, `${start} 必须刷新全局配置`);
    const globalRefresh = action.indexOf("await loadGlobalProviderConfig(bridge)");
    const workspaceRefresh = ["await loadWorkspace(bridge", "await reloadWorkspace(bridge"]
      .map((marker) => action.indexOf(marker))
      .filter((index) => index >= 0)
      .reduce((lowest, index) => Math.min(lowest, index), Number.POSITIVE_INFINITY);
    assert.ok(
      workspaceRefresh === Number.POSITIVE_INFINITY || globalRefresh < workspaceRefresh,
      `${start} 必须先恢复全局编辑状态，再刷新可选工作区路由`,
    );
  }
});

test("Provider 和用户默认配置协议只接受全局参数", () => {
  assert.deepEqual(parseStrictRuntimeParams("provider.list", {}), {});
  assert.deepEqual(parseStrictRuntimeParams("config.user.get", {}), {});
  assert.throws(
    () => parseStrictRuntimeParams("provider.list", { workspacePath: "/workspace" }),
    /workspacePath/u,
  );
  assert.throws(
    () => parseStrictRuntimeParams("config.user.get", { workspacePath: "/workspace" }),
    /workspacePath/u,
  );

  const provider = {
    id: "fixture",
    protocol: "openai" as const,
    baseURL: "https://example.test/v1",
    apiKeyEnv: "FIXTURE_KEY",
    models: ["fixture-model"],
    discoverModels: false,
  };
  assert.deepEqual(
    parseStrictRuntimeParams("provider.upsert", {
      provider,
      expectedRevision: "revision",
    }),
    { provider, expectedRevision: "revision" },
  );
  assert.deepEqual(
    parseStrictRuntimeParams("config.user.update", {
      defaults: {
        modelRouteId: "fixture/fixture-model",
        collaborationMode: "plan",
        orchestrationMode: "graph",
        permissionMode: "full-access",
      },
      expectedRevision: "revision",
    }),
    {
      defaults: {
        modelRouteId: "fixture/fixture-model",
        collaborationMode: "plan",
        orchestrationMode: "graph",
        permissionMode: "full-access",
      },
      expectedRevision: "revision",
    },
  );
  assert.throws(
    () =>
      parseStrictRuntimeParams("config.user.update", {
        defaults: { mode: "plan" },
        expectedRevision: "revision",
      } as never),
    /mode/u,
  );
  assert.throws(
    () =>
      parseStrictRuntimeParams("provider.upsert", {
        workspacePath: "/workspace",
        provider,
        expectedRevision: "revision",
      } as never),
    /workspacePath/u,
  );
});

test("Provider conflicts refresh configuration without replacing actionable server reasons", async () => {
  const source = await rendererSource("runtime.ts");
  const start = source.indexOf('label.startsWith("provider-")');
  assert.ok(start >= 0);
  const handler = source.slice(start, source.indexOf("reportFailure(error,", start));
  assert.match(handler, /error\.code === "CONFLICT"/u);
  assert.match(handler, /await loadGlobalProviderConfig\(bridge\)/u);
  assert.match(handler, /setMessage\(error\.message(?:, "error")?\)/u);
  assert.doesNotMatch(handler, /另一处更新|errorMessage\(error\)/u);
});

test("已移除的 Gemini 原生协议继续在公共协议边界被拒绝", () => {
  assert.throws(
    () =>
      parseStrictRuntimeParams("provider.upsert", {
        provider: {
          id: "removed-gemini",
          protocol: "gemini",
          baseURL: "https://generativelanguage.googleapis.com/v1beta",
          apiKeyEnv: "REMOVED_GEMINI_KEY",
          models: ["gemini-model"],
          discoverModels: false,
        },
        expectedRevision: "revision",
      } as never),
    /protocol/u,
  );
});

function sourceSection(source: string, startMarker: string, endMarker: string): string {
  const markerIndex = source.indexOf(startMarker);
  assert.ok(markerIndex >= 0, `missing source marker: ${startMarker}`);
  const end = source.indexOf(endMarker, markerIndex + startMarker.length);
  assert.ok(end > markerIndex, `missing source marker: ${endMarker}`);
  return source.slice(markerIndex, end);
}

async function rendererSource(fileName: string): Promise<string> {
  return readFile(
    new URL(`../../../apps/desktop/src/renderer/${fileName}`, import.meta.url),
    "utf8",
  );
}
