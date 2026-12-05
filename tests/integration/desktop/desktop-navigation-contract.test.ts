import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  appPrimaryNavigation,
  filterSettingsNavigationGroups,
  settingsNavigationGroups,
  sortSidebarTasks,
} from "../../../apps/desktop/src/renderer/navigation.js";

test("desktop main sidebar follows the task-first information architecture", async () => {
  assert.deepEqual(
    appPrimaryNavigation.map(({ label, to }) => ({ label, to })),
    [{ label: "定时任务", to: "/automations" }],
  );

  const source = await rendererSource("AppShell.tsx");
  assert.match(source, /aria-label="任务分组方式"/u);
  assert.match(source, /setGrouping\("time"\)/u);
  assert.match(source, /setGrouping\("project"\)/u);
  assert.match(source, /className="sidebar-project__header"/u);
  assert.doesNotMatch(source, /const resourceNav/u);
  assert.doesNotMatch(source, /sidebar-project__header"[\s\S]{0,180}to=\{newSessionHref/u);
});

test("settings replaces the task sidebar while extensions keep their dedicated routes", async () => {
  assert.deepEqual(
    settingsNavigationGroups.map((group) => ({
      label: group.label,
      items: group.items.map((item) => item.label),
    })),
    [
      { label: "偏好", items: ["通用", "项目"] },
      { label: "能力", items: ["模型", "子 Agent", "记忆"] },
      { label: "活动", items: ["用量"] },
      { label: "系统", items: ["手机连接", "数据", "外部任务", "健康"] },
    ],
  );
  const source = (await rendererSource("App.tsx")) + (await rendererSource("AppShell.tsx"));
  assert.match(source, /settingsRoute \? \(/u);
  assert.match(
    source,
    /location\.pathname\.startsWith\("\/settings"\)[\s\S]{0,100}location\.pathname\.startsWith\("\/extensions"\)/u,
  );
  assert.match(source, /<SettingsSidebar/u);
  assert.match(source, /path="extensions\/:kind" element=\{<ExtensionsPage \/>\}/u);
  assert.match(source, /path="settings" element=\{<SettingsPage \/>\}/u);
  const settingsRouteStart = source.indexOf('<Route path="settings"');
  const workspaceSettingsRouteStart = source.indexOf(
    'path="settings/workspaces"',
    settingsRouteStart,
  );
  assert.doesNotMatch(
    source.slice(settingsRouteStart, workspaceSettingsRouteStart),
    /WorkspaceRoute/u,
  );
});

test("invalid workspace query falls back to an interactive new task", async () => {
  const source = await rendererSource("pages/NewTaskPage.tsx");
  assert.match(
    source,
    /if \(workspacePath && !workspace\) \{\s+return <Navigate replace to="\/task\/new" \/>;\s+\}/u,
  );
});

test("existing work opens only through canonical session routes", async () => {
  const app = await rendererSource("App.tsx");
  assert.match(app, /path="session\/:sessionId"/u);
  assert.doesNotMatch(app, /task\/:runId|\bTaskPage\b/u);
  assert.doesNotMatch(app, /path="home"/u);
});

test("sidebar pending state includes prompts and is scoped by workspace plus session", async () => {
  const source = await rendererSource("AppShell.tsx");
  const sidebarTasks = source.slice(
    source.indexOf("function SidebarTasks"),
    source.indexOf("function SidebarSessionRow"),
  );
  assert.match(source, /prompts=\{data\.prompts\}/u);
  assert.match(sidebarTasks, /run\.workspacePath === session\.workspacePath/u);
  assert.match(sidebarTasks, /run\.sessionId === session\.id/u);
  assert.match(sidebarTasks, /sessionRunIds\.has\(approval\.runId\)/u);
  assert.match(sidebarTasks, /prompts\.some\(\(prompt\) => sessionRunIds\.has\(prompt\.runId\)\)/u);
  assert.match(sidebarTasks, /activeWorkspacePath === session\.workspacePath/u);
});

test("new task settings use only canonical independent defaults", async () => {
  const source = await rendererSource("conversation/useConversationPageModel.ts");
  const defaults = source.slice(
    source.indexOf("const newTaskSettings"),
    source.indexOf("const updateNewTaskSettings"),
  );
  assert.match(defaults, /defaults\.collaborationMode \?\? "agent"/u);
  assert.match(defaults, /defaults\.orchestrationMode \?\? "default"/u);
  assert.match(defaults, /defaults\.permissionMode \?\? "ask"/u);
  assert.doesNotMatch(defaults, /legacyMode/u);
});

test("deleting a session removes only its session-owned composer draft", async () => {
  const source = await rendererSource("AppShell.tsx");
  const deleteHandler = source.slice(
    source.indexOf("const handleDeleteSession"),
    source.indexOf("return (", source.indexOf("const handleDeleteSession")),
  );
  assert.match(
    deleteHandler,
    /if \(deleted\) \{[\s\S]{0,120}removePersistentDraft\([\s\S]{0,160}workspaceSessionKey/u,
  );
  assert.doesNotMatch(deleteHandler, /memory/i);
});

test("settings search narrows panes by label, group and keywords", () => {
  const labels = (query: string): string[] =>
    filterSettingsNavigationGroups(query).flatMap((group) => group.items.map((item) => item.label));
  assert.deepEqual(labels("模型"), ["模型", "子 Agent"]);
  assert.deepEqual(labels("备份"), ["数据"]);
  assert.deepEqual(labels("系统"), ["手机连接", "数据", "外部任务", "健康"]);
  assert.deepEqual(labels("不存在的设置"), []);
  const total = settingsNavigationGroups.reduce((count, group) => count + group.items.length, 0);
  assert.equal(labels("  ").length, total);
});

test("time grouping sorts pinned tasks first and then uses recency", () => {
  const sorted = sortSidebarTasks([
    { id: "older", updatedAt: 20 },
    { id: "pinned", updatedAt: 10, pinned: true },
    { id: "newer", updatedAt: 30 },
  ]);
  assert.deepEqual(
    sorted.map((item) => item.id),
    ["pinned", "newer", "older"],
  );
});

async function rendererSource(fileName: string): Promise<string> {
  return readFile(
    new URL(`../../../apps/desktop/src/renderer/${fileName}`, import.meta.url),
    "utf8",
  );
}
