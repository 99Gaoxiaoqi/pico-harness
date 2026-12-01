/// <reference lib="dom" />

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CapabilityList } from "../../../apps/desktop/src/renderer/components.js";
import type { CapabilityView } from "../../../apps/desktop/src/renderer/model.js";

Object.assign(globalThis, { React });

test("Skills 和 MCP 收拢到设置侧边栏，不会继承项目作用域", async () => {
  const source = await rendererSource("App.tsx");
  assert.match(source, /path="extensions\/:kind" element=\{<ExtensionsPage \/>\}/u);
  assert.doesNotMatch(source, /path="(?:skills|mcp|providers|usage)"/u);
  assert.doesNotMatch(source, /LegacySurfaceRedirect/u);
  assert.doesNotMatch(source, /resourceNav/u);
});

test("embedded MCP page keeps the user-level add action", async () => {
  const source = await rendererSource("pages/ExtensionsPage.tsx");
  const capabilityPage = source.slice(source.indexOf("export function CapabilityPage"));
  assert.match(capabilityPage, /embedded && kind === "mcp"/u);
  assert.match(capabilityPage, /添加用户级 MCP/u);
  assert.match(capabilityPage, /setAddingMcp\(\(visible\) => !visible\)/u);
});

test("composer no longer exposes the retired Discovery entry", async () => {
  const source = await rendererSource("pages/ConversationPage.tsx");
  assert.doesNotMatch(source, /name="discovery-depth"/u);
  assert.doesNotMatch(source, /startDiscovery|resumeDiscovery|cancelDiscovery/u);
  assert.doesNotMatch(source, /启动代码探索|取消探索|恢复探索/u);
});

test("扩展页保持用户级，项目有效能力仅由显式诊断入口加载", async () => {
  const source = await rendererSource("runtime.ts");
  const catalogSource = await rendererSource("useSessionCatalog.ts");
  const connectionSource = await rendererSource("useRuntimeConnection.ts");
  const workspaceLoader = catalogSource.slice(
    catalogSource.indexOf("const loadWorkspace = useCallback"),
    catalogSource.indexOf("const loadConversation = useCallback"),
  );
  const bootstrap = connectionSource.slice(
    connectionSource.indexOf("const bootstrap = useCallback"),
    connectionSource.indexOf(
      "useEffect(() =>",
      connectionSource.indexOf("const bootstrap = useCallback"),
    ),
  );
  assert.match(source, /optionalInvoke\(bridge, "skills\.user\.list", \{\}\)/u);
  assert.match(source, /optionalInvoke\(bridge, "mcp\.user\.list", \{\}\)/u);
  assert.match(bootstrap, /loadUserCapabilities\(bridge\)/u);
  assert.doesNotMatch(workspaceLoader, /config\.(?:skills|mcpServers)/u);
  assert.match(source, /invoke\(bridge, "skills\.effective\.list", \{ workspacePath \}\)/u);
  assert.match(source, /invoke\(bridge, "mcp\.effective\.list", \{ workspacePath \}\)/u);
  assert.match(source, /该项目尚未信任[\s\S]*已继续显示用户级列表/u);

  const appSource = await rendererSource("pages/ExtensionsPage.tsx");
  assert.match(appSource, /<span>用户级<\/span>/u);
  assert.match(appSource, /项目文件中的覆盖配置可通过高级诊断查看/u);
  const capabilityPage = appSource.slice(appSource.indexOf("export function CapabilityPage"));
  assert.doesNotMatch(capabilityPage, /actions\.selectWorkspace/u);
  assert.match(capabilityPage, /actions\.loadCapabilityScope\(kind, undefined\)/u);
  assert.doesNotMatch(capabilityPage, /actions\.loadCapabilityScope\(kind, event\.target\.value/u);
});

test("能力列表展示来源、只读、生效与遮蔽状态", () => {
  const items: readonly CapabilityView[] = [
    capability("user", "用户配置", false, true),
    capability("project", "项目配置", true, true),
    capability("plugin", "Plugin 配置", true, false, "user:mcp"),
  ];
  const html = renderToStaticMarkup(
    React.createElement(CapabilityList, {
      items,
      emptyTitle: "empty",
      emptyDetail: "empty",
      onDelete: () => undefined,
    }),
  );
  assert.match(html, />用户级</u);
  assert.match(html, />项目级</u);
  assert.match(html, />Plugin</u);
  assert.match(html, />可管理</u);
  assert.match(html, />只读</u);
  assert.match(html, />已生效</u);
  assert.match(html, />未生效</u);
  assert.match(html, /被 user:mcp 覆盖/u);
  const rows = [...html.matchAll(/<article\b[^>]*>[\s\S]*?<\/article>/gu)];
  assert.equal(rows.length, items.length);
  for (const [index, item] of items.entries()) {
    const buttons = [...rows[index]![0].matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/gu)];
    assert.equal(buttons.length, item.source?.scope === "user" ? 1 : 0);
    if (buttons.length) assert.match(buttons[0]![0], />删除</u);
  }
});

test("MCP 用户级增删使用 CAS 与幂等键，冲突后只刷新列表", async () => {
  const source = await rendererSource("runtime.ts");
  const actions = source.slice(
    source.indexOf("async addUserMcp"),
    source.indexOf("async queryUsage"),
  );
  assert.match(actions, /"mcp\.user\.upsert"/u);
  assert.match(actions, /"mcp\.user\.delete"/u);
  assert.equal(actions.match(/expectedRevision: revision/gu)?.length, 2);
  assert.equal(actions.match(/idempotencyKey: globalThis\.crypto\.randomUUID\(\)/gu)?.length, 2);
  assert.match(actions, /userItems\.some\(\(item\) => item\.name === server\.name\)/u);
  assert.match(actions, /不会覆盖现有配置，以避免丢失密钥/u);
  assert.match(
    source,
    /label\.startsWith\("mcp-user-"\)[\s\S]+await loadUserCapabilities\(bridge\)/u,
  );

  const appSource = await rendererSource("pages/ExtensionsPage.tsx");
  assert.match(appSource, /只新增配置，不会连接或启动服务/u);
  assert.doesNotMatch(appSource, /envKeys|headerKeys|headers\s*:|env\s*:/u);
});

function capability(
  scope: "user" | "project" | "plugin",
  sourceLabel: string,
  readOnly: boolean,
  effective: boolean,
  shadowedBy?: string,
): CapabilityView {
  return {
    id: scope,
    name: scope,
    description: `${scope} capability`,
    state: effective ? "ready" : "disabled",
    source: {
      scope,
      sourceId: `${scope}:source`,
      sourceLabel,
      readOnly,
      effective,
      ...(shadowedBy ? { shadowedBy } : {}),
    },
  };
}

async function rendererSource(fileName: string): Promise<string> {
  return readFile(
    new URL(`../../../apps/desktop/src/renderer/${fileName}`, import.meta.url),
    "utf8",
  );
}
