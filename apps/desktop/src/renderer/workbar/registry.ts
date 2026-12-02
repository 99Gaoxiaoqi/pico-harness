import { isMacPlatform } from "../platform.js";
import type { WorkbarTab, WorkbarToolKind } from "./workbar-types.js";

/** Platform-neutral key binding; the launcher renders it per operating system. */
export interface WorkbarShortcut {
  readonly key: string;
  readonly mod?: boolean;
  readonly ctrl?: boolean;
  readonly alt?: boolean;
  readonly shift?: boolean;
}

export interface WorkbarToolDefinition {
  readonly kind: WorkbarToolKind;
  readonly label: string;
  readonly description: string;
  readonly shortcut?: WorkbarShortcut;
  readonly multiple: boolean;
  readonly persistsAcrossRestart: boolean;
}

export interface WorkbarShortcutEvent {
  readonly key: string;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}

export const WORKBAR_TOOL_REGISTRY = [
  {
    kind: "side-chat",
    label: "侧聊",
    description: "从最近完成的回合建立临时分支对话",
    shortcut: { key: "s", mod: true, alt: true },
    multiple: true,
    persistsAcrossRestart: false,
  },
  {
    kind: "review",
    label: "变更",
    description: "查看工作区实时 Git 变更和差异",
    shortcut: { key: "g", ctrl: true, shift: true },
    multiple: false,
    persistsAcrossRestart: true,
  },
  {
    kind: "terminal",
    label: "终端",
    description: "在当前任务中新建一个终端",
    shortcut: { key: "`", ctrl: true },
    multiple: true,
    persistsAcrossRestart: false,
  },
  {
    kind: "browser",
    label: "浏览器",
    description: "打开用户与 Agent 共用的任务浏览器",
    shortcut: { key: "t", mod: true },
    multiple: false,
    persistsAcrossRestart: true,
  },
  {
    kind: "files",
    label: "生成文件",
    description: "查看当前任务生成的产物",
    shortcut: { key: "p", mod: true },
    multiple: false,
    persistsAcrossRestart: true,
  },
  {
    kind: "tasks",
    label: "待办",
    description: "查看和管理当前任务的待办账本",
    multiple: false,
    persistsAcrossRestart: true,
  },
  {
    kind: "inspector",
    label: "追踪",
    description: "查看执行追踪、上下文组成和工具详情",
    multiple: false,
    persistsAcrossRestart: true,
  },
  {
    kind: "graph",
    label: "Graph",
    description: "查看调度周期、Operator、产出与唤醒时间线",
    multiple: false,
    persistsAcrossRestart: true,
  },
] as const satisfies readonly WorkbarToolDefinition[];

/** Renders a shortcut for the current platform (⌘⌥S on macOS, Ctrl+Alt+S elsewhere). */
export function formatWorkbarShortcut(
  shortcut: WorkbarShortcut,
  mac: boolean = isMacPlatform(),
): string {
  const key = shortcut.key.toUpperCase();
  if (mac && !shortcut.ctrl && (shortcut.mod === true || shortcut.alt === true)) {
    return `${shortcut.mod ? "⌘" : ""}${shortcut.alt ? "⌥" : ""}${shortcut.shift ? "⇧" : ""}${key}`;
  }
  const parts: string[] = [];
  if (shortcut.mod || shortcut.ctrl) parts.push("Ctrl");
  if (shortcut.alt) parts.push("Alt");
  if (shortcut.shift) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

export function getWorkbarTool(kind: WorkbarToolKind): WorkbarToolDefinition {
  const tool = WORKBAR_TOOL_REGISTRY.find((candidate) => candidate.kind === kind);
  if (!tool) throw new Error(`Unknown Workbar tool: ${kind}`);
  return tool;
}

export function createWorkbarToolTab(kind: WorkbarToolKind): WorkbarTab {
  const tool = getWorkbarTool(kind);
  return { id: kind, kind, label: tool.label };
}

export function isStaticWorkbarToolTab(tab: WorkbarTab): boolean {
  if (tab.preview || tab.pinned) return false;
  const tool = WORKBAR_TOOL_REGISTRY.find((candidate) => candidate.kind === tab.kind);
  return Boolean(tool && !tool.multiple && tool.persistsAcrossRestart && tab.id === tool.kind);
}

/** Resolves global shortcuts without coupling the Registry to a browser event type. */
export function resolveWorkbarShortcut(event: WorkbarShortcutEvent): WorkbarToolKind | undefined {
  const key = event.key.toLowerCase();
  const mod = event.metaKey || event.ctrlKey;
  if (event.ctrlKey && event.shiftKey && !event.altKey && key === "g") return "review";
  if (event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && key === "`") {
    return "terminal";
  }
  if (mod && !event.shiftKey && !event.altKey && key === "t") return "browser";
  if (mod && !event.shiftKey && !event.altKey && key === "p") return "files";
  if (mod && event.altKey && !event.shiftKey && key === "s") return "side-chat";
  return undefined;
}
