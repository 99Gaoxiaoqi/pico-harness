import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderConfigView, ProviderView } from "../../../apps/desktop/src/renderer/model.js";
import {
  previewDeleteProvider,
  previewDeleteProviderCredential,
  previewSetDefaultModelRoute,
  previewSetProviderCredential,
  previewSetWebSearch,
  previewUpsertProvider,
  userDefaultsForRoute,
} from "../../../apps/desktop/src/renderer/provider-config-state.js";

const existing: ProviderView = {
  id: "fixture",
  protocol: "openai",
  baseURL: "https://example.test/v1",
  apiKeyEnv: "FIXTURE_KEY",
  models: ["fixture-model"],
  discoverModels: false,
  origin: "user",
  fingerprint: "fingerprint-1",
  credentialStatus: "missing",
  credentialSource: "none",
  storedCredentialPresent: false,
};

const config: ProviderConfigView = {
  supported: true,
  writable: true,
  revision: "rev-1",
  defaultModelRouteId: "fixture/fixture-model",
  userDefaults: {
    modelRouteId: "fixture/fixture-model",
    collaborationMode: "agent",
    webSearch: { enabled: true, source: "model" },
  },
  providers: [existing],
};

test("preview provider writes advance the revision and never mutate the input snapshot", () => {
  const created = previewUpsertProvider(
    config,
    {
      id: "new-route",
      protocol: "openai",
      baseURL: "https://example.test/v1",
      apiKeyEnv: "NEW_KEY",
      models: ["new-model"],
      discoverModels: true,
    },
    "  secret  ",
  );
  assert.equal(created.revision, "rev-1-next");
  assert.equal(created.providers.length, 2);
  assert.deepEqual(
    created.providers.find((provider) => provider.id === "new-route"),
    {
      id: "new-route",
      protocol: "openai",
      baseURL: "https://example.test/v1",
      apiKeyEnv: "NEW_KEY",
      models: ["new-model"],
      discoverModels: true,
      origin: "user",
      fingerprint: "preview-new-route-fingerprint",
      credentialStatus: "ready",
      credentialSource: "config",
      storedCredentialPresent: true,
    },
  );
  // Replacing an existing connection keeps its fingerprint and credential status.
  const replaced = previewUpsertProvider(config, {
    id: "fixture",
    protocol: "openai",
    baseURL: "https://example.test/v1",
    apiKeyEnv: "FIXTURE_KEY",
    models: ["fixture-model"],
    discoverModels: false,
  });
  assert.equal(replaced.providers[0]?.fingerprint, "fingerprint-1");
  assert.equal(replaced.providers[0]?.credentialStatus, "missing");
  assert.equal(config.providers[0]?.credentialStatus, "missing");
});

test("preview route, search, and credential transitions keep user defaults intact", () => {
  const clearedRoute = previewSetDefaultModelRoute(config, undefined);
  assert.equal(clearedRoute.userDefaults.modelRouteId, undefined);
  assert.equal(clearedRoute.userDefaults.collaborationMode, "agent");

  const searched = previewSetWebSearch(config, { enabled: false, source: "external" });
  assert.deepEqual(searched.userDefaults.webSearch, { enabled: false, source: "external" });
  assert.deepEqual(config.userDefaults.webSearch, { enabled: true, source: "model" });

  const withCredential = previewSetProviderCredential(config, "fixture");
  assert.equal(withCredential.providers[0]?.credentialStatus, "ready");
  assert.equal(withCredential.providers[0]?.credentialSource, "config");
  assert.equal(withCredential.providers[0]?.storedCredentialPresent, true);
  assert.equal(
    previewDeleteProviderCredential(withCredential, "fixture").providers[0]?.credentialSource,
    "none",
  );

  const deleted = previewDeleteProvider(config, "fixture");
  assert.deepEqual(deleted.providers, []);
  assert.equal(config.providers.length, 1);
});

test("userDefaultsForRoute only carries defined defaults", () => {
  assert.deepEqual(userDefaultsForRoute({}, undefined), {});
  assert.deepEqual(
    userDefaultsForRoute(
      {
        collaborationMode: "plan",
        orchestrationMode: "graph",
        permissionMode: "ask",
        thinkingEffort: "high",
      },
      "route/one",
    ),
    {
      modelRouteId: "route/one",
      collaborationMode: "plan",
      orchestrationMode: "graph",
      permissionMode: "ask",
      thinkingEffort: "high",
    },
  );
});
