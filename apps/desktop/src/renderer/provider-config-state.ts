import type { RuntimeUserDefaults } from "@pico/protocol";
import type {
  ProviderConfigView,
  ProviderDraft,
  ProviderView,
  UserDefaultsView,
  WebSearchSettingsView,
} from "./model.js";

function nextRevision(revision: string): string {
  return `${revision}-next`;
}

/** Preview-mode provider writes: local projection only, no transport. */
export function previewUpsertProvider(
  config: ProviderConfigView,
  provider: ProviderDraft,
  newConnectionSecret?: string,
): ProviderConfigView {
  const previous = config.providers.find((item) => item.id === provider.id);
  const next: ProviderView = {
    ...provider,
    origin: "user",
    fingerprint: previous?.fingerprint ?? `preview-${provider.id}-fingerprint`,
    credentialStatus:
      newConnectionSecret || provider.auth === "none"
        ? "ready"
        : (previous?.credentialStatus ?? "missing"),
    credentialSource: newConnectionSecret ? "config" : (previous?.credentialSource ?? "none"),
    storedCredentialPresent:
      Boolean(newConnectionSecret) || (previous?.storedCredentialPresent ?? false),
  };
  return {
    ...config,
    revision: nextRevision(config.revision),
    providers: [...config.providers.filter((item) => item.id !== provider.id), next],
  };
}

export function previewDeleteProvider(
  config: ProviderConfigView,
  providerId: string,
): ProviderConfigView {
  return {
    ...config,
    revision: nextRevision(config.revision),
    providers: config.providers.filter((provider) => provider.id !== providerId),
  };
}

export function previewSetDefaultModelRoute(
  config: ProviderConfigView,
  modelRouteId?: string,
): ProviderConfigView {
  return {
    ...config,
    revision: nextRevision(config.revision),
    userDefaults: { ...config.userDefaults, modelRouteId },
  };
}

export function previewSetWebSearch(
  config: ProviderConfigView,
  webSearch: WebSearchSettingsView,
): ProviderConfigView {
  return {
    ...config,
    revision: nextRevision(config.revision),
    userDefaults: { ...config.userDefaults, webSearch },
  };
}

export function previewSetProviderCredential(
  config: ProviderConfigView,
  providerId: string,
): ProviderConfigView {
  return {
    ...config,
    revision: nextRevision(config.revision),
    providers: config.providers.map((provider) =>
      provider.id === providerId
        ? {
            ...provider,
            credentialStatus: "ready",
            credentialSource: "config",
            storedCredentialPresent: true,
          }
        : provider,
    ),
  };
}

export function previewDeleteProviderCredential(
  config: ProviderConfigView,
  providerId: string,
): ProviderConfigView {
  return {
    ...config,
    revision: nextRevision(config.revision),
    providers: config.providers.map((provider) =>
      provider.id === providerId
        ? {
            ...provider,
            credentialStatus: "missing",
            credentialSource: "none",
            storedCredentialPresent: false,
          }
        : provider,
    ),
  };
}

/** User defaults sent to `config.user.update` when switching the default route. */
export function userDefaultsForRoute(
  defaults: UserDefaultsView,
  modelRouteId?: string,
): RuntimeUserDefaults {
  return {
    ...(modelRouteId ? { modelRouteId } : {}),
    ...(defaults.collaborationMode ? { collaborationMode: defaults.collaborationMode } : {}),
    ...(defaults.orchestrationMode ? { orchestrationMode: defaults.orchestrationMode } : {}),
    ...(defaults.permissionMode ? { permissionMode: defaults.permissionMode } : {}),
    ...(defaults.thinkingEffort ? { thinkingEffort: defaults.thinkingEffort } : {}),
    ...(defaults.webSearch ? { webSearch: defaults.webSearch } : {}),
  };
}
