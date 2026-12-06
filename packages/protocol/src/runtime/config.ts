// Provider and user configuration contracts with their parameter/result rules.
import type {
  EmptyParams,
  JsonObject,
  RuntimeCollaborationMode,
  RuntimeConfigSource,
  RuntimeCredentialSource,
  RuntimeCredentialStatus,
  RuntimeOrchestrationMode,
  RuntimePermissionMode,
  RuntimeProviderKind,
  WorkspaceParams,
} from "./base.js";
import { invalidParams } from "./errors.js";
import {
  assertNestedShape,
  booleanParam,
  collaborationModeParam,
  exactParamShape,
  exactResultShape,
  finiteNumberParam,
  jsonObjectParam,
  noParams,
  oneOfParam,
  orchestrationModeParam,
  permissionModeParam,
  providerProtocolParam,
  resultArray,
  resultBoolean,
  resultFiniteNumber,
  resultJsonObject,
  resultOneOf,
  resultShape,
  resultString,
  resultStringArray,
  stringArrayParam,
  stringParam,
  workspaceParams,
} from "./validation.js";
import type { RuntimeParamRule, RuntimeParamValidator, RuntimeResultRule } from "./validation.js";

/** Public endpoint projection shared with Host patch comparison and remote results. */
export function publicProviderEndpoint(input: string): string {
  try {
    const url = new URL(input);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "[地址不可展示]";
  }
}

export type RuntimeProviderInput = JsonObject & {
  readonly id: string;
  readonly protocol: RuntimeProviderKind;
  readonly modelProtocols?: Readonly<Record<string, RuntimeProviderKind>>;
  readonly baseURL: string;
  readonly apiKeyEnv: string;
  readonly auth?: "api-key" | "none";
  readonly models: readonly string[];
  readonly disabledModels?: readonly string[];
  readonly discoverModels: boolean;
  readonly modelCapabilities?: JsonObject;
};

export type RuntimeModelRouteCapabilities = {
  readonly contextWindowTokens?: number;
  readonly contextSource?: "config" | "profile_default" | "catalog_snapshot";
  readonly maxOutputTokens?: number;
  readonly outputSource?: "config" | "provider_default" | "catalog_snapshot";
  readonly displayName?: string;
  readonly metadataSource?: "models_dev_snapshot";
  readonly vision?: boolean | "unknown";
  readonly reasoning?: boolean | "unknown";
  readonly reasoningLevels?: readonly string[];
  readonly reasoningSource?:
    | "config"
    | "provider_metadata"
    | "model_rule"
    | "unknown"
    | "catalog_snapshot";
  readonly toolCall?: boolean | "unknown";
  readonly nativeWebSearch: {
    readonly available: boolean;
    readonly reason: string;
    readonly adapter?: "openai-web-search" | "anthropic-web-search";
  };
};

export type RuntimeProviderProfile = RuntimeProviderInput & {
  readonly resolvedModelCapabilities?: Readonly<Record<string, RuntimeModelRouteCapabilities>>;
  readonly origin: Extract<RuntimeConfigSource, "user" | "environment">;
  readonly fingerprint: string;
  readonly credentialStatus: RuntimeCredentialStatus;
  readonly credentialSource: RuntimeCredentialSource;
  /** A durable config or provider-scoped system credential exists. */
  readonly storedCredentialPresent: boolean;
};

export type RuntimeUserDefaults = JsonObject & {
  readonly modelRouteId?: string;
  readonly collaborationMode?: RuntimeCollaborationMode;
  readonly orchestrationMode?: RuntimeOrchestrationMode;
  readonly permissionMode?: RuntimePermissionMode;
  readonly thinkingEffort?: string;
  readonly webSearch?: { readonly enabled: boolean; readonly source: "model" | "external" };
  readonly memory?: {
    readonly recallMode?: "lexical" | "selector" | "hybrid";
    readonly recallShadow?: boolean;
    readonly recallTriggerPolicy?: "always" | "adaptive";
    readonly recallTriggerNoHits?: number;
    readonly recallTriggerMaxSkips?: number;
    readonly recallDecayFactor?: number;
  };
};

export type RuntimeUserConfig = JsonObject & {
  readonly version: 1;
  readonly defaults: RuntimeUserDefaults;
  readonly providers: readonly RuntimeProviderInput[];
};

export type RuntimeEffectiveConfig = JsonObject & {
  readonly defaultModelRouteId?: string;
  readonly defaults: RuntimeUserDefaults;
  readonly providers: readonly RuntimeProviderProfile[];
  readonly sources: JsonObject;
  readonly revisions: {
    readonly user: string;
    readonly project: string;
  };
};

const modelProtocolsParam: RuntimeParamRule = (value, path) => {
  jsonObjectParam(value, path);
  for (const [model, protocol] of Object.entries(value as JsonObject)) {
    if (
      !model.trim() ||
      model !== model.trim() ||
      ["__proto__", "constructor", "prototype"].includes(model)
    ) {
      throw invalidParams(`${path} contains an invalid model id`);
    }
    providerProtocolParam(protocol, `${path}.${model}`);
  }
};

const runtimeProviderParam: RuntimeParamRule = (value, path) => {
  assertNestedShape(
    value,
    path,
    {
      id: stringParam,
      protocol: providerProtocolParam,
      baseURL: stringParam,
      apiKeyEnv: stringParam,
      models: stringArrayParam,
      discoverModels: booleanParam,
    },
    {
      disabledModels: stringArrayParam,
      modelCapabilities: jsonObjectParam,
      modelProtocols: modelProtocolsParam,
      auth: oneOfParam(["api-key", "none"]),
    },
  );
};

export const runtimeUserDefaultsParam: RuntimeParamRule = (value, path) => {
  assertNestedShape(
    value,
    path,
    {},
    {
      modelRouteId: stringParam,
      collaborationMode: collaborationModeParam,
      orchestrationMode: orchestrationModeParam,
      permissionMode: permissionModeParam,
      thinkingEffort: stringParam,
      webSearch: (value, path) =>
        assertNestedShape(value, path, {
          enabled: booleanParam,
          source: oneOfParam(["model", "external"]),
        }),
      memory: (value, path) =>
        assertNestedShape(
          value,
          path,
          {},
          {
            recallMode: oneOfParam(["lexical", "selector", "hybrid"]),
            recallShadow: booleanParam,
            recallTriggerPolicy: oneOfParam(["always", "adaptive"]),
            recallTriggerNoHits: finiteNumberParam,
            recallTriggerMaxSkips: finiteNumberParam,
            recallDecayFactor: finiteNumberParam,
          },
        ),
    },
  );
};

const runtimeProviderInputResult = resultShape(
  {
    id: resultString,
    protocol: resultOneOf(["openai", "claude", "responses"]),
    baseURL: resultString,
    apiKeyEnv: resultString,
    models: resultStringArray,
    discoverModels: resultBoolean,
  },
  {
    disabledModels: resultStringArray,
    modelCapabilities: resultJsonObject,
    modelProtocols: resultJsonObject,
    auth: resultOneOf(["api-key", "none"]),
  },
);

const resolvedModelCapabilitiesResult: RuntimeResultRule = (value, path) => {
  resultJsonObject(value, path);
  const capability = exactResultShape(
    {
      nativeWebSearch: exactResultShape(
        { available: resultBoolean, reason: resultString },
        { adapter: resultOneOf(["openai-web-search", "anthropic-web-search"]) },
      ),
    },
    {
      contextWindowTokens: resultFiniteNumber,
      contextSource: resultOneOf(["config", "profile_default", "catalog_snapshot"]),
      maxOutputTokens: resultFiniteNumber,
      outputSource: resultOneOf(["config", "provider_default", "catalog_snapshot"]),
      displayName: resultString,
      metadataSource: resultOneOf(["models_dev_snapshot"]),
      vision: resultOneOf([true, false, "unknown"]),
      reasoning: resultOneOf([true, false, "unknown"]),
      reasoningLevels: resultArray(resultString),
      reasoningSource: resultOneOf([
        "config",
        "provider_metadata",
        "model_rule",
        "unknown",
        "catalog_snapshot",
      ]),
      toolCall: resultOneOf([true, false, "unknown"]),
    },
  );
  for (const [model, metadata] of Object.entries(value as JsonObject))
    capability(metadata, `${path}.${model}`);
};

const runtimeProviderProfileResult = resultShape(
  {
    id: resultString,
    protocol: resultOneOf(["openai", "claude", "responses"]),
    baseURL: resultString,
    apiKeyEnv: resultString,
    models: resultStringArray,
    discoverModels: resultBoolean,
    origin: resultOneOf(["user", "environment"]),
    fingerprint: resultString,
    credentialStatus: resultOneOf(["ready", "missing", "environment", "unsupported"]),
    credentialSource: resultOneOf(["config", "keychain", "environment", "none"]),
    storedCredentialPresent: resultBoolean,
  },
  {
    disabledModels: resultStringArray,
    availableModels: resultStringArray,
    resolvedModelCapabilities: resolvedModelCapabilitiesResult,
    modelCapabilities: resultJsonObject,
    modelProtocols: resultJsonObject,
    auth: resultOneOf(["api-key", "none"]),
  },
);

const runtimeUserDefaultsResult = exactResultShape(
  {},
  {
    modelRouteId: resultString,
    collaborationMode: resultOneOf(["agent", "plan", "research"]),
    orchestrationMode: resultOneOf(["default", "graph", "swarm"]),
    permissionMode: resultOneOf(["ask", "auto", "full-access"]),
    thinkingEffort: resultString,
    webSearch: exactResultShape({
      enabled: resultBoolean,
      source: resultOneOf(["model", "external"]),
    }),
    memory: exactResultShape(
      {},
      {
        recallMode: resultOneOf(["lexical", "selector", "hybrid"]),
        recallShadow: resultBoolean,
        recallTriggerPolicy: resultOneOf(["always", "adaptive"]),
        recallTriggerNoHits: resultFiniteNumber,
        recallTriggerMaxSkips: resultFiniteNumber,
        recallDecayFactor: resultFiniteNumber,
      },
    ),
  },
);

const runtimeUserConfigResult = resultShape({
  version: resultOneOf([1]),
  defaults: runtimeUserDefaultsResult,
  providers: resultArray(runtimeProviderInputResult),
});

const runtimeEffectiveConfigResult = resultShape(
  {
    defaults: runtimeUserDefaultsResult,
    providers: resultArray(runtimeProviderProfileResult),
    sources: resultJsonObject,
    revisions: exactResultShape({ user: resultString, project: resultString }),
  },
  { defaultModelRouteId: resultString },
);

export type ConfigMethodMap = {
  readonly "config.get": {
    readonly params: WorkspaceParams;
    readonly result: { readonly config: JsonObject; readonly version: number };
  };
  readonly "config.update": {
    readonly params: WorkspaceParams & {
      readonly patch: JsonObject;
      readonly expectedVersion: number;
    };
    readonly result: { readonly config: JsonObject; readonly version: number };
  };
  readonly "config.user.get": {
    readonly params: EmptyParams;
    readonly result: { readonly config: RuntimeUserConfig; readonly revision: string };
  };
  readonly "config.user.update": {
    readonly params: {
      readonly defaults: RuntimeUserDefaults;
      readonly expectedRevision: string;
    };
    readonly result: { readonly config: RuntimeUserConfig; readonly revision: string };
  };
  readonly "config.effective.get": {
    readonly params: WorkspaceParams;
    readonly result: { readonly config: RuntimeEffectiveConfig };
  };
  readonly "provider.list": {
    readonly params: EmptyParams;
    readonly result: {
      readonly providers: readonly RuntimeProviderProfile[];
      readonly revision: string;
    };
  };
  readonly "provider.test": {
    readonly params: { readonly providerId: string; readonly model: string };
    readonly result: {
      readonly ok: boolean;
      readonly durationMs: number;
      readonly message: string;
    };
  };
  readonly "provider.upsert": {
    readonly params: {
      readonly provider: RuntimeProviderInput;
      readonly expectedRevision: string;
      readonly inputMode?: "public-patch";
    };
    readonly result: {
      readonly provider: RuntimeProviderProfile;
      readonly revision: string;
    };
  };
  /**
   * Trusted local-host import used by TUI. The secret is write-only and never
   * appears in the result, events, or persisted user configuration.
   */
  readonly "provider.importEnvironment": {
    readonly params: {
      readonly provider: RuntimeProviderInput;
      readonly defaultModel: string;
      readonly secret: string;
      readonly expectedRevision: string;
    };
    readonly result: {
      readonly provider: RuntimeProviderProfile;
      readonly revision: string;
    };
  };
  readonly "provider.delete": {
    readonly params: { readonly providerId: string; readonly expectedRevision: string };
    readonly result: { readonly deleted: true; readonly revision: string };
  };
  readonly "provider.credential.status": {
    readonly params: { readonly providerId: string };
    readonly result: {
      readonly providerId: string;
      readonly status: RuntimeCredentialStatus;
      readonly source: RuntimeCredentialSource;
      readonly storedCredentialPresent: boolean;
      readonly providerFingerprint: string;
    };
  };
  readonly "provider.credential.set": {
    readonly params: {
      readonly providerId: string;
      readonly secret: string;
      readonly expectedRevision: string;
    };
    readonly result: {
      readonly providerId: string;
      readonly status: "ready";
      readonly source: "config";
      readonly storedCredentialPresent: true;
      readonly providerFingerprint: string;
      readonly revision: string;
    };
  };
  readonly "provider.credential.delete": {
    readonly params: {
      readonly providerId: string;
      readonly expectedRevision: string;
    };
    readonly result: {
      readonly providerId: string;
      readonly status: RuntimeCredentialStatus;
      readonly source: RuntimeCredentialSource;
      readonly storedCredentialPresent: boolean;
      readonly providerFingerprint: string;
      readonly revision: string;
    };
  };
};

export const configParamValidators = {
  "config.get": workspaceParams,
  "config.update": exactParamShape({
    workspacePath: stringParam,
    patch: jsonObjectParam,
    expectedVersion: finiteNumberParam,
  }),
  "config.user.get": noParams,
  "config.user.update": exactParamShape({
    defaults: runtimeUserDefaultsParam,
    expectedRevision: stringParam,
  }),
  "config.effective.get": workspaceParams,
  "provider.list": noParams,
  "provider.test": exactParamShape({ providerId: stringParam, model: stringParam }),
  "provider.upsert": exactParamShape(
    {
      provider: runtimeProviderParam,
      expectedRevision: stringParam,
    },
    { inputMode: oneOfParam(["public-patch"]) },
  ),
  "provider.importEnvironment": exactParamShape({
    provider: runtimeProviderParam,
    defaultModel: stringParam,
    secret: stringParam,
    expectedRevision: stringParam,
  }),
  "provider.delete": exactParamShape({ providerId: stringParam, expectedRevision: stringParam }),
  "provider.credential.status": exactParamShape({ providerId: stringParam }),
  "provider.credential.set": exactParamShape({
    providerId: stringParam,
    secret: stringParam,
    expectedRevision: stringParam,
  }),
  "provider.credential.delete": exactParamShape({
    providerId: stringParam,
    expectedRevision: stringParam,
  }),
} satisfies Readonly<Record<keyof ConfigMethodMap, RuntimeParamValidator>>;

export const configResultValidators = {
  "config.get": exactResultShape({ config: resultJsonObject, version: resultFiniteNumber }),
  "config.update": exactResultShape({ config: resultJsonObject, version: resultFiniteNumber }),
  "config.user.get": exactResultShape({
    config: runtimeUserConfigResult,
    revision: resultString,
  }),
  "config.user.update": exactResultShape({
    config: runtimeUserConfigResult,
    revision: resultString,
  }),
  "config.effective.get": exactResultShape({ config: runtimeEffectiveConfigResult }),
  "provider.list": exactResultShape({
    providers: resultArray(runtimeProviderProfileResult),
    revision: resultString,
  }),
  "provider.test": exactResultShape({
    ok: resultBoolean,
    durationMs: resultFiniteNumber,
    message: resultString,
  }),
  "provider.upsert": exactResultShape({
    provider: runtimeProviderProfileResult,
    revision: resultString,
  }),
  "provider.importEnvironment": exactResultShape({
    provider: runtimeProviderProfileResult,
    revision: resultString,
  }),
  "provider.delete": exactResultShape({
    deleted: resultOneOf([true]),
    revision: resultString,
  }),
  "provider.credential.status": exactResultShape({
    providerId: resultString,
    status: resultOneOf(["ready", "missing", "environment", "unsupported"]),
    source: resultOneOf(["config", "keychain", "environment", "none"]),
    storedCredentialPresent: resultBoolean,
    providerFingerprint: resultString,
  }),
  "provider.credential.set": exactResultShape({
    providerId: resultString,
    status: resultOneOf(["ready"]),
    source: resultOneOf(["config"]),
    storedCredentialPresent: resultOneOf([true]),
    providerFingerprint: resultString,
    revision: resultString,
  }),
  "provider.credential.delete": exactResultShape({
    providerId: resultString,
    status: resultOneOf(["ready", "missing", "environment", "unsupported"]),
    source: resultOneOf(["config", "keychain", "environment", "none"]),
    storedCredentialPresent: resultBoolean,
    providerFingerprint: resultString,
    revision: resultString,
  }),
} satisfies Readonly<Record<keyof ConfigMethodMap, RuntimeResultRule>>;
