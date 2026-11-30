import { EffectiveConfigResolver } from "@pico/pico-host/input/effective-config";
import { UserConfigStore } from "@pico/pico-host/input/user-config-store";
import { resolvePicoHome } from "@pico/storage/pico-paths";
import {
  loadEffectiveModelRuntime,
  type EffectiveModelRuntime,
} from "@pico/pico-host/provider/effective-model-runtime";
import type { ProviderConfig } from "@pico/runtime/provider-config";
import type { ProviderKind } from "@pico/pico-host/provider/factory";
import type { ModelRoute } from "@pico/pico-host/provider/model-router";

export interface RealModel {
  readonly runtime: EffectiveModelRuntime;
  readonly provider: ProviderKind;
  /** Contains the process-local credential and must never be logged or persisted. */
  readonly config: ProviderConfig;
  readonly route: ModelRoute;
}

export interface LoadUserDefaultRealModelOptions {
  /** Explicit user-configured route for an authorized test run; does not change defaults. */
  readonly modelRouteId?: string | undefined;
  readonly picoHome?: string | undefined;
  readonly workDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

let configuredModelPromise: Promise<RealModel> | undefined;

export function configuredUserDefaultRealModel(): Promise<RealModel> {
  configuredModelPromise ??= loadUserDefaultRealModel();
  return configuredModelPromise;
}

export async function loadUserDefaultRealModel(
  options: LoadUserDefaultRealModelOptions = {},
): Promise<RealModel> {
  const picoHome = options.picoHome ?? resolvePicoHome();
  const env = options.env ?? process.env;
  const userConfigStore = new UserConfigStore({ picoHome });
  const userSnapshot = await userConfigStore.read();
  const routeId = options.modelRouteId ?? userSnapshot.config.defaults?.modelRouteId;
  if (!routeId) {
    throw new Error("真实模型 E2E 要求用户配置提供 defaults.modelRouteId");
  }
  const separator = routeId.indexOf("/");
  const providerId = routeId.slice(0, separator);
  const model = routeId.slice(separator + 1);
  const userProvider = userSnapshot.config.providers[providerId];
  if (!userProvider) {
    throw new Error(`用户默认模型路由 ${routeId} 未引用用户 Provider`);
  }
  if (!userProvider.discoverModels && !userProvider.models.includes(model)) {
    throw new Error(`用户默认模型路由 ${routeId} 不在用户 Provider 模型列表中`);
  }

  const configResolver = new EffectiveConfigResolver({ userConfigStore });
  const runtime = await loadEffectiveModelRuntime({
    workDir: options.workDir ?? picoHome,
    // Real-model tests use the user default unless a configured route is explicitly selected.
    // projectTrusted:false
    // keeps the run hermetic——本仓库项目配置（permissions/sandbox/MCP 等）一律
    // 不参与。项目侧 model 默认路由已退役（2026-08-17），此处不再是绕开手段，
    // 只是纯粹的测试隔离。
    projectTrusted: false,
    env,
    userConfigStore,
    configResolver,
  });
  if (
    (!options.modelRouteId && runtime.config.defaultModelRouteId !== routeId) ||
    runtime.config.sources["defaults.modelRouteId"] !== "user" ||
    runtime.config.sources[`providers.${providerId}`] !== "user"
  ) {
    throw new Error("真实模型 E2E 未解析到用户级默认模型路由");
  }
  const configured = runtime.router.providerConfig(routeId);
  if (configured.route.id !== routeId || configured.route.providerId !== providerId) {
    throw new Error("真实模型 E2E Provider 配置与用户默认路由不一致");
  }
  return { runtime, ...configured };
}
