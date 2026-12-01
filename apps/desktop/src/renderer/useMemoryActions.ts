import { useCallback, useMemo, useRef } from "react";
import type { MutableRefObject } from "react";
import {
  MEMORY_PAGINATION_RUNTIME_CAPABILITY,
  type RuntimeMemoryConsolidationReceipt,
  type RuntimeMemoryConsolidationUndoResult,
  type RuntimeMemoryItem,
  type RuntimeMemorySettings,
  type RuntimeResult,
} from "@pico/protocol";
import type { DesktopBridge } from "../preload/contract.js";
import { previewData } from "./fixture.js";
import type { MemoryScopePage, MemoryScopeTab } from "./memory-scope.js";
import {
  appendMemoryPage,
  latestUserMemorySettings,
  memoryPageRevisionChanged,
  removeMemoryItem,
  replaceMemoryItem,
  upsertMemoryItem,
} from "./memory-selectors.js";
import type { MemoryItemPatch, MemorySettingsPatch } from "./model.js";
import {
  EXPERIENCE_FEEDBACK_CAPABILITY,
  MEMORY_LEARNING_V3_CAPABILITY,
  TASK_EXPERIENCE_CAPABILITY,
  WORKSPACE_MEMORY_CAPABILITY,
} from "./runtime-capabilities.js";
import { friendlyErrorMessage } from "./runtime-errors.js";
import type { RuntimePerform, RuntimePorts } from "./runtime-ports.js";
import { invoke, isMemoryConflict, RuntimeInvocationError } from "./runtime-request.js";

export interface MemoryActions {
  loadUserMemorySettings(): Promise<RuntimeMemorySettings>;
  updateUserMemorySettings(
    expectedVersion: number,
    patch: MemorySettingsPatch,
  ): Promise<RuntimeMemorySettings>;
  refreshMemory(): Promise<void>;
  queryMemoryScope?(
    workspacePath: string,
    tab: MemoryScopeTab,
    cursor?: string,
  ): Promise<MemoryScopePage>;
  queryMemoryConsolidationHistory(
    workspacePath: string,
  ): Promise<{ readonly receipts: readonly RuntimeMemoryConsolidationReceipt[] }>;
  undoMemoryConsolidation(
    workspacePath: string,
    batchId: string,
  ): Promise<RuntimeMemoryConsolidationUndoResult>;
  loadMoreMemory(): Promise<void>;
  createMemoryItem(text: string): Promise<RuntimeMemoryItem | undefined>;
  queryMemoryContext(query: string): Promise<RuntimeResult<"memory.context.preview"> | undefined>;
  queryMemoryMetrics(input?: {
    includeJobs?: boolean;
    from?: number;
    to?: number;
  }): Promise<RuntimeResult<"memory.metrics.get"> | undefined>;
  updateMemoryItem(
    itemId: string,
    expectedVersion: number,
    patch: MemoryItemPatch,
  ): Promise<RuntimeMemoryItem | undefined>;
  deleteMemoryItem(itemId: string, expectedVersion: number): Promise<boolean>;
  updateMemorySettings(
    expectedVersion: number,
    patch: MemorySettingsPatch,
  ): Promise<RuntimeMemorySettings | undefined>;
}

export interface MemoryDomainPorts extends RuntimePorts {
  readonly getBridge: () => DesktopBridge | undefined;
  readonly perform: RuntimePerform;
  readonly runtimeCapabilitiesRef: MutableRefObject<Set<string>>;
  readonly bumpExecutionLearningRevision: () => void;
}

export interface MemoryDomain {
  readonly loadMemory: (bridge: DesktopBridge, workspacePath: string) => Promise<void>;
  readonly loadUserMemorySettings: (bridge: DesktopBridge) => Promise<RuntimeMemorySettings>;
  readonly applyUserMemorySettings: (settings: RuntimeMemorySettings) => void;
  readonly actions: MemoryActions;
}

function memoryLearningVersion(
  capabilities: ReadonlySet<string>,
): { readonly learningVersion: 2 | 3 } | Record<string, never> {
  return capabilities.has(TASK_EXPERIENCE_CAPABILITY) ||
    capabilities.has(MEMORY_LEARNING_V3_CAPABILITY)
    ? { learningVersion: capabilities.has(MEMORY_LEARNING_V3_CAPABILITY) ? 3 : 2 }
    : {};
}

/**
 * Owns workspace/user memory loading, paging, and mutations. Panels only render
 * the projected `data.memory` slice and call these actions.
 */
export function useMemoryActions(ports: MemoryDomainPorts): MemoryDomain {
  const {
    preview,
    dataRef,
    setData,
    notify,
    perform,
    getBridge,
    runtimeCapabilitiesRef,
    bumpExecutionLearningRevision,
  } = ports;
  const generationRef = useRef(0);

  const applyUserMemorySettings = useCallback(
    (settings: RuntimeMemorySettings) => {
      setData((current) => ({
        ...current,
        memory: {
          ...current.memory,
          settings: latestUserMemorySettings(current.memory.settings, settings),
        },
      }));
    },
    [setData],
  );

  const loadUserMemorySettings = useCallback(
    async (bridge: DesktopBridge): Promise<RuntimeMemorySettings> => {
      if (preview && dataRef.current.memory.settings) return dataRef.current.memory.settings;
      const { settings } = await invoke(bridge, "memory.settings.get", {});
      applyUserMemorySettings(settings);
      return settings;
    },
    [applyUserMemorySettings, dataRef, preview],
  );

  const loadMemory = useCallback(
    async (bridge: DesktopBridge, workspacePath: string) => {
      const generation = generationRef.current + 1;
      generationRef.current = generation;
      const isCurrentLoad = () =>
        generationRef.current === generation && dataRef.current.workspacePath === workspacePath;
      if (!runtimeCapabilitiesRef.current.has(WORKSPACE_MEMORY_CAPABILITY)) {
        setData((current) => ({
          ...current,
          memory: {
            workspacePath,
            items: [],
            settings: current.memory.settings,
            status: "degraded",
            error: "当前 Runtime 未提供工作区记忆能力。请完整重启 Pico 后重试。",
          },
        }));
        return;
      }
      if (preview) {
        setData((current) => ({
          ...current,
          memory: {
            ...previewData.memory,
            settings: latestUserMemorySettings(
              current.memory.settings,
              previewData.memory.settings,
            ),
          },
        }));
        return;
      }
      setData((current) => ({
        ...current,
        memory: { ...current.memory, workspacePath, status: "loading", error: undefined },
      }));
      try {
        const [itemsResult, settingsResult] = await Promise.all([
          invoke(bridge, "memory.list", {
            workspacePath,
            lifecycleStates: ["active", "archived"],
            limit: 50,
            ...memoryLearningVersion(runtimeCapabilitiesRef.current),
            ...(runtimeCapabilitiesRef.current.has(MEMORY_PAGINATION_RUNTIME_CAPABILITY)
              ? { paged: true as const }
              : {}),
          }),
          invoke(bridge, "memory.settings.get", { workspacePath }),
        ]);
        if (!isCurrentLoad()) return;
        setData((current) => ({
          ...current,
          memory: {
            workspacePath,
            items: itemsResult.items,
            pageInfo: itemsResult.pageInfo,
            settings: latestUserMemorySettings(current.memory.settings, settingsResult.settings),
            status: "ready",
          },
        }));
      } catch (error) {
        if (isCurrentLoad()) {
          setData((current) => ({
            ...current,
            memory: {
              ...current.memory,
              workspacePath,
              status: "error",
              error: friendlyErrorMessage(error),
            },
          }));
        }
        throw error;
      }
    },
    [dataRef, preview, runtimeCapabilitiesRef, setData],
  );

  const actions = useMemo<MemoryActions>(
    () => ({
      async refreshMemory() {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return;
        await perform("memory-refresh", async (bridge) => {
          await loadMemory(bridge, workspacePath);
          if (dataRef.current.workspacePath === workspacePath) bumpExecutionLearningRevision();
        });
      },
      async queryMemoryScope(workspacePath, tab, cursor) {
        const home = dataRef.current.picoHome;
        const allowed = () =>
          dataRef.current.picoHome === home &&
          (dataRef.current.workspacePath !== workspacePath || dataRef.current.trusted) &&
          dataRef.current.workspaces.some(
            (workspace) => workspace.path === workspacePath && workspace.trusted,
          );
        if (!allowed()) throw new Error("该工作区不可用或尚未信任，未读取记忆。");
        if (preview) return { memory: { items: previewData.memory.items } };
        const bridge = getBridge();
        if (!bridge) throw new Error("当前连接不可用。");
        let result: MemoryScopePage;
        if (tab === "pending") {
          if (
            !(
              runtimeCapabilitiesRef.current.has(TASK_EXPERIENCE_CAPABILITY) ||
              runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
            )
          )
            throw new Error("当前 Host 不支持经验审核，请更新后重试。");
          result = {
            suggestions: await invoke(bridge, "memory.learning.query", {
              workspacePath,
              ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? { learningVersion: 3 as const }
                : {}),
            }),
          };
        } else if (tab === "usage") {
          if (!runtimeCapabilitiesRef.current.has(EXPERIENCE_FEEDBACK_CAPABILITY))
            throw new Error("当前 Host 不支持经验使用记录，请更新后重试。");
          result = {
            usage: await invoke(bridge, "memory.experience.query", {
              workspacePath,
              ...(runtimeCapabilitiesRef.current.has(MEMORY_LEARNING_V3_CAPABILITY)
                ? { learningVersion: 3 as const }
                : {}),
              limit: 50,
              ...(cursor ? { cursor } : {}),
            }),
          };
        } else {
          if (!runtimeCapabilitiesRef.current.has(WORKSPACE_MEMORY_CAPABILITY))
            throw new Error("当前 Host 不支持记忆管理。");
          result = {
            memory: await invoke(bridge, "memory.list", {
              workspacePath,
              lifecycleStates: [tab === "archived" ? "archived" : "active"],
              limit: 50,
              ...memoryLearningVersion(runtimeCapabilitiesRef.current),
              ...(runtimeCapabilitiesRef.current.has(MEMORY_PAGINATION_RUNTIME_CAPABILITY)
                ? { paged: true as const, ...(cursor ? { cursor } : {}) }
                : {}),
            }),
          };
        }
        // A trust revocation or host switch invalidates even an already returned read.
        if (!allowed()) throw new Error("工作区权限或连接已变化，请重新选择范围。");
        return result;
      },
      async queryMemoryConsolidationHistory(workspacePath) {
        const home = dataRef.current.picoHome;
        const allowed = () =>
          dataRef.current.picoHome === home &&
          dataRef.current.workspacePath === workspacePath &&
          dataRef.current.trusted &&
          dataRef.current.workspaces.some(
            (workspace) => workspace.path === workspacePath && workspace.trusted,
          );
        const bridge = getBridge();
        if (preview || !bridge || !allowed())
          throw new Error("需要连接并信任当前工作区后才能读取自动整理记录。");
        const result = await invoke(bridge, "memory.consolidation.history", { workspacePath });
        if (!allowed()) throw new Error("工作区权限或连接已变化，请重新选择范围。");
        return result;
      },
      async undoMemoryConsolidation(workspacePath, batchId) {
        const home = dataRef.current.picoHome;
        const allowed = () =>
          dataRef.current.picoHome === home &&
          dataRef.current.workspacePath === workspacePath &&
          dataRef.current.trusted &&
          dataRef.current.workspaces.some(
            (workspace) => workspace.path === workspacePath && workspace.trusted,
          );
        const bridge = getBridge();
        if (preview || !bridge || !allowed())
          throw new Error("需要连接并信任当前工作区后才能撤销自动整理。");
        const result = await invoke(bridge, "memory.consolidation.undo", {
          workspacePath,
          batchId,
        });
        if (!allowed()) throw new Error("工作区权限或连接已变化，请重新选择范围。");
        return result;
      },
      async loadMoreMemory() {
        const current = dataRef.current;
        const workspacePath = current.workspacePath;
        const page = current.memory.pageInfo;
        const cursor = page?.nextCursor;
        if (!workspacePath || !current.trusted || current.memory.status !== "ready" || !cursor)
          return;
        const read = ++generationRef.current;
        setData((data) => ({
          ...data,
          memory: { ...data.memory, status: "loading", error: undefined },
        }));
        await perform("memory-more", async (bridge) => {
          try {
            const result = await invoke(bridge, "memory.list", {
              workspacePath,
              paged: true,
              limit: 50,
              cursor,
              lifecycleStates: ["active", "archived"],
              ...memoryLearningVersion(runtimeCapabilitiesRef.current),
            });
            if (read !== generationRef.current || dataRef.current.workspacePath !== workspacePath)
              return;
            if (!result.pageInfo || memoryPageRevisionChanged(page, result.pageInfo))
              throw new RuntimeInvocationError("CONFLICT", "记忆列表已变化，请刷新后继续。", false);
            setData((data) => ({
              ...data,
              memory: {
                ...data.memory,
                items: appendMemoryPage(data.memory.items, result.items),
                pageInfo: result.pageInfo,
                status: "ready",
                error: undefined,
              },
            }));
          } catch (error) {
            if (read !== generationRef.current || dataRef.current.workspacePath !== workspacePath)
              return;
            if (isMemoryConflict(error)) {
              await loadMemory(bridge, workspacePath);
              return;
            }
            setData((data) => ({
              ...data,
              memory: { ...data.memory, status: "ready", error: friendlyErrorMessage(error) },
            }));
            throw error;
          }
        });
      },
      async createMemoryItem(text) {
        const workspacePath = dataRef.current.workspacePath;
        const content = text.trim();
        if (!workspacePath || !dataRef.current.trusted || !content) return undefined;
        let created: RuntimeMemoryItem | undefined;
        notify(undefined);
        await perform("memory-create", async (bridge) => {
          if (preview) {
            const now = Date.now();
            const itemId = crypto.randomUUID();
            created = {
              itemId,
              version: 1,
              content,
              kind: "note",
              statementType: "fact",
              temporalType: "undated",
              scopeType: "workspace",
              scopeKey: workspacePath,
              eventStartedAt: null,
              eventEndedAt: null,
              observedAt: now,
              lifecycleState: "active",
              origin: "user_requested",
              contentHash: `preview:${itemId}`,
              createdAt: now,
              updatedAt: now,
              sources: [],
            };
          } else {
            try {
              created = (await invoke(bridge, "memory.create", { workspacePath, text: content }))
                .item;
            } catch (error) {
              if (
                error instanceof RuntimeInvocationError &&
                error.code === "INVALID_PARAMS" &&
                error.message.includes("安全扫描")
              )
                throw new Error(
                  "内容未通过记忆安全检查，尚未保存。请移除疑似密钥等敏感信息后重试。",
                  { cause: error },
                );
              throw error;
            }
          }
          if (dataRef.current.workspacePath !== workspacePath) return;
          const item = created;
          // The write is already durable. Show its result even if the follow-up read fails.
          setData((current) =>
            current.workspacePath !== workspacePath
              ? current
              : {
                  ...current,
                  memory: {
                    ...current.memory,
                    workspacePath,
                    items: upsertMemoryItem(
                      current.memory.workspacePath === workspacePath ? current.memory.items : [],
                      item,
                    ),
                  },
                },
          );
          if (!preview) {
            try {
              await loadMemory(bridge, workspacePath);
            } catch {
              if (dataRef.current.workspacePath === workspacePath)
                notify("记忆已保存，但列表刷新失败。请点击刷新重试。", "error");
            }
          }
        });
        return created;
      },
      async queryMemoryContext(query) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted || !query.trim()) return undefined;
        let result: RuntimeResult<"memory.context.preview"> | undefined;
        await perform("memory-preview", async (bridge) => {
          result = preview
            ? {
                items: [],
                budget: {
                  maxItems: 3,
                  maxTokens: 320,
                  usedItems: 0,
                  usedTokens: 0,
                  truncated: false,
                },
                block: "",
                references: [],
                diagnostics: [],
              }
            : await invoke(bridge, "memory.context.preview", {
                workspacePath,
                query: query.trim(),
                ...memoryLearningVersion(runtimeCapabilitiesRef.current),
              });
        });
        return dataRef.current.workspacePath === workspacePath ? result : undefined;
      },
      async queryMemoryMetrics(input = {}) {
        let result: RuntimeResult<"memory.metrics.get"> | undefined;
        await perform("memory-metrics", async (bridge) => {
          const to = input.to ?? Date.now();
          result = preview
            ? {
                metrics: {
                  scope: "user",
                  from: input.from ?? Math.max(0, to - 7 * 86_400_000),
                  to,
                  groups: [],
                  unknownReceiptCount: 0,
                },
              }
            : await invoke(bridge, "memory.metrics.get", {
                ...(input.from === undefined ? {} : { from: input.from }),
                ...(input.to === undefined ? {} : { to: input.to }),
                ...(input.includeJobs &&
                runtimeCapabilitiesRef.current.has("memory-extraction-durable-v1")
                  ? { includeJobs: true }
                  : {}),
              });
        });
        return result;
      },
      async updateMemoryItem(itemId, expectedVersion, patch) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return undefined;
        let updated: RuntimeMemoryItem | undefined;
        await perform("memory-update", async (bridge) => {
          if (preview) {
            const item = dataRef.current.memory.items.find(
              (candidate) => candidate.itemId === itemId,
            );
            if (!item || item.version !== expectedVersion) return;
            updated = {
              ...item,
              sources: ("sources" in item ? item.sources : []) as RuntimeMemoryItem["sources"],
              ...patch,
              version: item.version + 1,
              updatedAt: Date.now(),
              ...(Object.keys(patch).some((key) => key !== "lifecycleState")
                ? { origin: "user_requested" as const, sources: [] }
                : {}),
            };
            const nextItem = updated;
            setData((current) => ({
              ...current,
              memory: {
                ...current.memory,
                items: replaceMemoryItem(current.memory.items, itemId, nextItem),
              },
            }));
          } else {
            const result = await invoke(bridge, "memory.update", {
              workspacePath,
              itemId,
              expectedVersion,
              idempotencyKey: crypto.randomUUID(),
              ...patch,
            });
            updated = result.item;
            await loadMemory(bridge, workspacePath);
          }
          notify("记忆已更新。");
        });
        return updated;
      },
      async deleteMemoryItem(itemId, expectedVersion) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return false;
        return perform("memory-delete", async (bridge) => {
          if (preview) {
            setData((current) => ({
              ...current,
              memory: {
                ...current.memory,
                items: removeMemoryItem(current.memory.items, itemId),
              },
            }));
          } else {
            await invoke(bridge, "memory.delete", {
              workspacePath,
              itemId,
              expectedVersion,
              idempotencyKey: crypto.randomUUID(),
            });
            await loadMemory(bridge, workspacePath);
          }
          notify("记忆已删除，无法撤销。");
        });
      },
      async updateMemorySettings(expectedVersion, patch) {
        const workspacePath = dataRef.current.workspacePath;
        if (!workspacePath || !dataRef.current.trusted) return undefined;
        let updated: RuntimeMemorySettings | undefined;
        await perform("memory-settings", async (bridge) => {
          if (preview) {
            const settings = dataRef.current.memory.settings;
            if (!settings || settings.version !== expectedVersion) return;
            const nextSettings: RuntimeMemorySettings = {
              ...settings,
              ...patch,
              version: settings.version + 1,
            };
            updated = nextSettings;
            applyUserMemorySettings(nextSettings);
          } else {
            const result = await invoke(bridge, "memory.settings.update", {
              workspacePath,
              expectedVersion,
              idempotencyKey: crypto.randomUUID(),
              ...patch,
            });
            updated = result.settings;
            applyUserMemorySettings(result.settings);
            await loadMemory(bridge, workspacePath);
          }
          notify("记忆设置已更新。");
        });
        return updated;
      },
      async loadUserMemorySettings() {
        if (preview && dataRef.current.memory.settings) return dataRef.current.memory.settings;
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        return loadUserMemorySettings(bridge);
      },
      async updateUserMemorySettings(expectedVersion, patch) {
        if (preview) {
          const settings = dataRef.current.memory.settings;
          if (!settings || settings.version !== expectedVersion)
            throw new RuntimeInvocationError("CONFLICT", "记忆设置已变化，请重试。", false);
          const next = { ...settings, ...patch, version: settings.version + 1 };
          applyUserMemorySettings(next);
          return next;
        }
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        try {
          const result = await invoke(bridge, "memory.settings.update", {
            expectedVersion,
            idempotencyKey: crypto.randomUUID(),
            ...patch,
          });
          applyUserMemorySettings(result.settings);
          return result.settings;
        } catch (error) {
          if (isMemoryConflict(error)) await loadUserMemorySettings(bridge);
          throw error;
        }
      },
    }),
    [
      applyUserMemorySettings,
      bumpExecutionLearningRevision,
      dataRef,
      getBridge,
      loadMemory,
      loadUserMemorySettings,
      notify,
      perform,
      preview,
      runtimeCapabilitiesRef,
      setData,
    ],
  );

  return { loadMemory, loadUserMemorySettings, applyUserMemorySettings, actions };
}
