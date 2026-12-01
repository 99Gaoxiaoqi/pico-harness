import assert from "node:assert/strict";
import test from "node:test";
import {
  forgetSessionSettings,
  getOrCreateSessionSettings,
  setSessionAdditionalDirectories,
  setSessionCollaborationMode,
  setSessionPermissionMode,
  setSessionTitle,
} from "@pico/pico-host/config/session-settings";
import {
  createEmptyUsageSnapshot,
  SESSION_RUNTIME_STATE_VERSION,
  type PersistedSessionSettings,
  type SessionRuntimePersistence,
  type SessionRuntimeStateSnapshot,
} from "@pico/core/session-runtime-state";
import type { ExecutionBoundary } from "@pico/core/permission-profile";

/** GOV-33：settingsBySession 是 durable runtime_state.settings 的派生缓存，不是第二权威。 */
test("session settings cache mirrors durable runtime state across restart", () => {
  const sessionId = "settings-cache-consistency";
  const cwd = "/tmp/pico-settings-cache-consistency";
  const picoHome = "/tmp/pico-settings-cache-consistency-home";
  let durableSettings: PersistedSessionSettings | undefined;
  let durableBoundary: ExecutionBoundary | undefined;
  const persistence: SessionRuntimePersistence = {
    getRuntimeStateSnapshot(): SessionRuntimeStateSnapshot {
      return {
        stateVersion: SESSION_RUNTIME_STATE_VERSION,
        ...(durableSettings ? { settings: structuredClone(durableSettings) } : {}),
        ...(durableBoundary ? { boundary: structuredClone(durableBoundary) } : {}),
        usage: createEmptyUsageSnapshot(),
      };
    },
    updateRuntimeState(patch) {
      if (patch.settings) durableSettings = structuredClone(patch.settings);
      if (patch.boundary) durableBoundary = structuredClone(patch.boundary);
    },
  };
  const defaults = {
    sessionId,
    cwd,
    picoHome,
    provider: "openai" as const,
    model: "test",
    modelRouteId: "openai/test",
  };

  try {
    const settings = getOrCreateSessionSettings(defaults, { persistence });
    assert.ok(durableSettings, "creating settings must write the durable authority");

    assert.equal(setSessionPermissionMode(settings, "auto").ok, true);
    assert.equal(setSessionCollaborationMode(settings, "plan").ok, true);
    assert.equal(setSessionTitle(settings, "缓存一致性").ok, true);
    setSessionAdditionalDirectories(settings, [cwd, `${cwd}/extra`]);

    assert.deepEqual(
      {
        provider: durableSettings.provider,
        model: durableSettings.model,
        modelRouteId: durableSettings.modelRouteId,
        collaborationMode: durableSettings.collaborationMode,
        orchestrationMode: durableSettings.orchestrationMode,
        permissionMode: durableSettings.permissionMode,
        thinkingEffort: durableSettings.thinkingEffort,
        thinkingEffortExplicit: durableSettings.thinkingEffortExplicit,
        title: durableSettings.title,
        additionalDirectories: durableSettings.additionalDirectories,
      },
      {
        provider: settings.provider,
        model: settings.model,
        modelRouteId: settings.modelRouteId,
        collaborationMode: settings.collaborationMode,
        orchestrationMode: settings.orchestrationMode,
        permissionMode: settings.permissionMode,
        thinkingEffort: settings.thinkingEffort,
        thinkingEffortExplicit: settings.thinkingEffortExplicit,
        title: settings.title,
        additionalDirectories: [...settings.additionalDirectories],
      },
      "every durable settings write must be visible from the in-memory view",
    );

    forgetSessionSettings(sessionId, cwd, picoHome);
    const restored = getOrCreateSessionSettings(defaults, { persistence });
    assert.notEqual(restored, settings, "restart must rebuild the cache from durable state");
    assert.equal(restored.permissionMode, "auto");
    assert.equal(restored.collaborationMode, "plan");
    assert.equal(restored.title, "缓存一致性");
    assert.deepEqual(restored.additionalDirectories, durableSettings.additionalDirectories);
  } finally {
    forgetSessionSettings(sessionId, cwd, picoHome);
  }
});
