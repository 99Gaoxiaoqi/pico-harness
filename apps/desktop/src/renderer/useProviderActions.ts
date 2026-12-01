import { useCallback, useMemo, useRef } from "react";
import {
  isJsonValue,
  type DesktopRuntimeMethod,
  type RuntimeParams,
  type RuntimeProviderInput,
  type RuntimeResult,
} from "@pico/protocol";
import type { MutableRefObject } from "react";
import type { DesktopBridge } from "../preload/contract.js";
import type { ProviderDraft, WebSearchSettingsView } from "./model.js";
import { parseProviderConfig } from "./runtime-projections/configuration.js";
import { saveProviderConnection } from "./provider-connection.js";
import {
  previewDeleteProvider,
  previewDeleteProviderCredential,
  previewSetDefaultModelRoute,
  previewSetProviderCredential,
  previewSetWebSearch,
  previewUpsertProvider,
  userDefaultsForRoute,
} from "./provider-config-state.js";
import { friendlyErrorMessage } from "./runtime-errors.js";
import type { RuntimePerform, RuntimePorts } from "./runtime-ports.js";

const SHARED_CONFIG_CAPABILITY = "shared-config-v1";
export { SHARED_CONFIG_CAPABILITY };

export interface ProviderActions {
  upsertProvider(
    provider: ProviderDraft,
    newConnectionSecret?: string,
    createOnly?: boolean,
  ): Promise<boolean>;
  deleteProvider(providerId: string): Promise<boolean>;
  setDefaultModelRoute(modelRouteId?: string): Promise<boolean>;
  refreshProviders(): Promise<void>;
  testProviderConnection(
    providerId: string,
    model: string,
  ): Promise<RuntimeResult<"provider.test">>;
  setWebSearch(settings: WebSearchSettingsView): Promise<boolean>;
  setProviderCredential(
    providerId: string,
    secret: string,
    expectedRevision: string,
  ): Promise<boolean>;
  deleteProviderCredential(providerId: string, expectedRevision: string): Promise<boolean>;
}

export interface ProviderDomainPorts extends RuntimePorts {
  readonly runtimeCapabilitiesRef: MutableRefObject<Set<string>>;
  readonly getBridge: () => DesktopBridge | undefined;
  readonly perform: RuntimePerform;
  readonly reloadWorkspace: (bridge: DesktopBridge, workspacePath: string) => Promise<void>;
}

export interface ProviderDomain {
  /** Global config loader shared by bootstrap, focus refresh, and conflict recovery. */
  readonly loadGlobalProviderConfig: (bridge: DesktopBridge) => Promise<void>;
  readonly actions: ProviderActions;
}

export function useProviderActions(ports: ProviderDomainPorts): ProviderDomain {
  const {
    preview,
    dataRef,
    setData,
    request,
    notify,
    perform,
    getBridge,
    reloadWorkspace,
    runtimeCapabilitiesRef,
  } = ports;
  const loadGenerationRef = useRef(0);

  const loadGlobalProviderConfig = useCallback(
    async (bridge: DesktopBridge) => {
      const generation = loadGenerationRef.current + 1;
      loadGenerationRef.current = generation;
      if (!runtimeCapabilitiesRef.current.has(SHARED_CONFIG_CAPABILITY)) {
        setData((current) => ({
          ...current,
          providerConfig: parseProviderConfig({}, false),
          notices: {
            ...current.notices,
            providers: "当前 Runtime 缺少统一配置能力。请完全退出并重新启动 Pico 后再管理连接。",
          },
        }));
        return;
      }

      const capture = async <Method extends DesktopRuntimeMethod>(
        key: string,
        method: Method,
        params: RuntimeParams<Method>,
      ): Promise<readonly [string, { readonly value?: unknown; readonly error?: string }]> => {
        try {
          return [key, { value: await request(bridge, method, params) }];
        } catch (error) {
          return [key, { error: friendlyErrorMessage(error) }];
        }
      };
      const entries = await Promise.all([
        capture("providerRegistry", "provider.list", {}),
        capture("userConfig", "config.user.get", {}),
      ]);
      if (loadGenerationRef.current !== generation) return;
      const values: Record<string, unknown> = {};
      const errors: string[] = [];
      for (const [key, result] of entries) {
        if (result.error) errors.push(result.error);
        else values[key] = result.value;
      }
      setData((current) => {
        const notices = { ...current.notices };
        if (errors.length > 0) notices.providers = errors.join("；");
        else delete notices.providers;
        return {
          ...current,
          providerConfig: parseProviderConfig(values, true),
          notices,
        };
      });
    },
    [request, runtimeCapabilitiesRef, setData],
  );

  const actions = useMemo<ProviderActions>(
    () => ({
      async upsertProvider(provider, newConnectionSecret, createOnly = false) {
        const providerConfig = dataRef.current.providerConfig;
        if (
          (createOnly || newConnectionSecret !== undefined) &&
          ((provider.auth !== "none" && !newConnectionSecret?.trim()) ||
            providerConfig.providers.some((item) => item.id === provider.id))
        ) {
          notify("API Key 不能为空，且新连接 ID 不能与已有连接重复。", "error");
          return false;
        }
        if (!providerConfig.writable) {
          notify(
            providerConfig.supported
              ? "连接配置尚未完整加载，请重新加载后再试。"
              : "当前 Runtime 不支持统一连接配置。请完全退出并重新启动 Pico。",
            "error",
          );
          return false;
        }
        return perform("provider-save", async (bridge) => {
          if (preview) {
            setData((current) => ({
              ...current,
              providerConfig: previewUpsertProvider(
                current.providerConfig,
                provider,
                newConnectionSecret,
              ),
            }));
            notify(`连接 ${provider.id} 已保存。`);
            return;
          }
          if (provider.modelCapabilities && !isJsonValue(provider.modelCapabilities)) {
            throw new Error("连接的模型能力配置必须是 JSON 对象。");
          }
          const runtimeProvider: RuntimeProviderInput = {
            id: provider.id,
            protocol: provider.protocol,
            ...(provider.modelProtocols ? { modelProtocols: provider.modelProtocols } : {}),
            ...(provider.auth ? { auth: provider.auth } : {}),
            baseURL: provider.baseURL,
            apiKeyEnv: provider.apiKeyEnv,
            models: provider.models,
            ...(provider.disabledModels ? { disabledModels: provider.disabledModels } : {}),
            discoverModels: provider.discoverModels,
            ...(provider.modelCapabilities
              ? { modelCapabilities: provider.modelCapabilities }
              : {}),
          };
          try {
            const params = { provider: runtimeProvider, expectedRevision: providerConfig.revision };
            if (createOnly || newConnectionSecret !== undefined) {
              await saveProviderConnection(
                (method, input) => request(bridge, method, input),
                params,
                newConnectionSecret,
              );
            } else {
              await request(bridge, "provider.upsert", params);
            }
          } finally {
            // Reconcile partial writes and unknown transport outcomes before allowing a retry.
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await reloadWorkspace(bridge, workspacePath);
          }
          notify(`连接 ${provider.id} 已保存。`);
        });
      },
      async deleteProvider(providerId) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        return perform("provider-delete", async (bridge) => {
          if (!preview) {
            await request(bridge, "provider.delete", {
              providerId,
              expectedRevision: providerConfig.revision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await reloadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: previewDeleteProvider(current.providerConfig, providerId),
            }));
          }
          notify(`连接 ${providerId} 已删除。`);
        });
      },
      async setDefaultModelRoute(modelRouteId) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        const defaults = userDefaultsForRoute(providerConfig.userDefaults, modelRouteId);
        return perform("provider-default", async (bridge) => {
          if (!preview) {
            await request(bridge, "config.user.update", {
              defaults,
              expectedRevision: providerConfig.revision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await reloadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: previewSetDefaultModelRoute(current.providerConfig, modelRouteId),
            }));
          }
          notify(modelRouteId ? "默认模型已更新。" : "已清除用户默认模型。");
        });
      },
      async refreshProviders() {
        await perform("provider-refresh", async (bridge) => {
          if (!preview) {
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await reloadWorkspace(bridge, workspacePath);
          }
        });
      },
      async testProviderConnection(providerId, model) {
        if (preview) return { ok: false, durationMs: 0, message: "预览模式无法测试连接" };
        const bridge = getBridge();
        if (!bridge) throw new Error("本地 Runtime 未连接");
        return request(bridge, "provider.test", { providerId, model });
      },
      async setWebSearch(webSearch) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        return perform("web-search-settings", async (bridge) => {
          if (!preview) {
            try {
              await request(bridge, "config.user.update", {
                defaults: {
                  ...Object.fromEntries(
                    Object.entries(providerConfig.userDefaults).filter(
                      ([, value]) => value !== undefined,
                    ),
                  ),
                  webSearch,
                },
                expectedRevision: providerConfig.revision,
              });
            } finally {
              // Recover the current revision after conflicts or unknown write outcomes.
              await loadGlobalProviderConfig(bridge);
            }
          } else {
            setData((current) => ({
              ...current,
              providerConfig: previewSetWebSearch(current.providerConfig, webSearch),
            }));
          }
          notify("联网搜索设置已保存，下一次运行生效。");
        });
      },
      async setProviderCredential(providerId, secret, expectedRevision) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable || !secret) return false;
        return perform("provider-credential", async (bridge) => {
          if (!preview) {
            await request(bridge, "provider.credential.set", {
              providerId,
              secret,
              expectedRevision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await reloadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: previewSetProviderCredential(current.providerConfig, providerId),
            }));
          }
          notify(`连接 ${providerId} 的 API Key 已保存到 ~/.pico/config.json。`);
        });
      },
      async deleteProviderCredential(providerId, expectedRevision) {
        const providerConfig = dataRef.current.providerConfig;
        if (!providerConfig.writable) return false;
        return perform("provider-credential-delete", async (bridge) => {
          if (!preview) {
            await request(bridge, "provider.credential.delete", {
              providerId,
              expectedRevision,
            });
            await loadGlobalProviderConfig(bridge);
            const workspacePath = dataRef.current.workspacePath;
            if (workspacePath) await reloadWorkspace(bridge, workspacePath);
          } else {
            setData((current) => ({
              ...current,
              providerConfig: previewDeleteProviderCredential(current.providerConfig, providerId),
            }));
          }
          notify(`连接 ${providerId} 在 ~/.pico/config.json 中的 API Key 已删除。`);
        });
      },
    }),
    [
      dataRef,
      getBridge,
      loadGlobalProviderConfig,
      notify,
      perform,
      preview,
      reloadWorkspace,
      request,
      setData,
    ],
  );

  return { loadGlobalProviderConfig, actions };
}
