export type SidebarTaskGrouping = "time" | "project";

export const appPrimaryNavigation = [
  { to: "/automations", label: "定时任务", kind: "automations", scoped: true },
] as const;

/** Keywords widen Settings search beyond the visible nav label. */
export const settingsNavigationGroups = [
  {
    label: "偏好",
    items: [
      {
        to: "/settings",
        label: "通用",
        kind: "general",
        end: true,
        keywords: ["联网搜索", "搜索来源", "登录时启动", "关闭后行为", "后台运行"],
      },
      {
        to: "/settings/workspaces",
        label: "项目",
        kind: "workspaces",
        keywords: ["工作区", "无项目任务", "移除项目"],
      },
    ],
  },
  {
    label: "能力",
    items: [
      {
        to: "/settings/models",
        label: "模型",
        kind: "models",
        keywords: ["Provider", "凭证", "模型选择"],
      },
      {
        to: "/settings/subagents",
        label: "子 Agent",
        kind: "subagents",
        keywords: ["子代理", "并发", "模型"],
      },
      {
        to: "/settings/memory",
        label: "记忆",
        kind: "memory",
        keywords: ["用户记忆", "策略", "经验"],
      },
    ],
  },
  {
    label: "活动",
    items: [
      { to: "/settings/usage", label: "用量", kind: "usage", keywords: ["Token", "费用", "统计"] },
    ],
  },
  {
    label: "系统",
    items: [
      {
        to: "/settings/mobile",
        label: "手机连接",
        kind: "mobile",
        keywords: ["远程", "二维码", "设备"],
      },
      { to: "/settings/data", label: "数据", kind: "data", keywords: ["存储位置", "备份", "恢复"] },
      {
        to: "/settings/external-tasks",
        label: "外部任务",
        kind: "externalTasks",
        keywords: ["导入", "外部"],
      },
      {
        to: "/settings/system",
        label: "健康",
        kind: "system",
        keywords: ["诊断", "运行时", "状态"],
      },
    ],
  },
] as const;

/** Settings search matches the visible label, its group, and the item's keywords. */
export function filterSettingsNavigationGroups(query: string) {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return settingsNavigationGroups;
  return settingsNavigationGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) =>
        [item.label, group.label, ...item.keywords].some((word) =>
          word.toLocaleLowerCase().includes(normalized),
        ),
      ),
    }))
    .filter((group) => group.items.length > 0);
}

export function sortSidebarTasks<
  T extends { readonly pinned?: boolean | undefined; readonly updatedAt: number },
>(sessions: readonly T[]): T[] {
  return [...sessions].sort(
    (left, right) =>
      Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)) ||
      right.updatedAt - left.updatedAt,
  );
}
