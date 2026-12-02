import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { RUNTIME_ERROR_CODES, RuntimeProtocolError } from "@pico/protocol";
import type { JsonValue } from "@pico/protocol";
import {
  DesktopSessionSettingsService,
  type DesktopSessionSettingsContext,
} from "../../../packages/pico-host/src/desktop-session-settings-service.js";
import { createDefaultSessionSettings } from "../../../packages/pico-host/src/config/session-settings.js";
import type { ModelRouter } from "../../../packages/pico-host/src/provider/model-router.js";
import type { Session } from "../../../packages/pico-host/src/session.js";

// The settings domain only reads `routes` and reasoning levels from the router.
const ROUTER = {
  routes: [
    {
      id: "route-1",
      provider: "openai",
      model: "gpt-test",
      baseURL: "https://example.invalid",
      capabilities: { reasoningProfile: { levels: ["off", "high"] } },
    },
  ],
} as unknown as ModelRouter;

function createHarness(t: TestContext, mode: "ask" | "full-access" = "ask") {
  const picoHome = mkdtempSync(join(tmpdir(), "pico-session-settings-"));
  t.after(() => rmSync(picoHome, { recursive: true, force: true }));
  const calls: string[] = [];
  const settings = createDefaultSessionSettings({
    sessionId: "s1",
    cwd: "/canonical",
    provider: "openai",
    model: "gpt-test",
    modelRouteId: "route-1",
    permissionMode: mode,
  });
  const session = {
    id: "s1",
    flushPersistence: async () => {
      calls.push("flush");
    },
    runtimeEventStore: undefined,
  } as unknown as Session;
  const published: unknown[] = [];
  const context: DesktopSessionSettingsContext = {
    picoHome,
    now: () => 1,
    requireTrustedSession: async () => "/canonical",
    requireIdleTrustedSession: async () => "/canonical",
    withSession: async (_workspacePath, _sessionId, operation) => operation(session),
    withPinnedSession: async (_workspacePath, _sessionId, operation) => operation(session),
    getSessionSettings: async () => settings,
    getSessionModelRouter: async () => ROUTER,
    revokeWindowsTaskNetwork: async (sessionId) => {
      calls.push(`revoke-network:${sessionId}`);
    },
    invalidateCapabilitySession: (sessionId, reason) => {
      calls.push(`invalidate:${sessionId}:${reason}`);
    },
    revokeSessionGrants: async (sessionId, workspacePath) => {
      calls.push(`revoke-grants:${sessionId}:${workspacePath}`);
    },
    publishSettingsUpdated: (workspacePath, sessionId, value) => {
      published.push({ workspacePath, sessionId, value });
    },
  };
  return {
    service: new DesktopSessionSettingsService(context),
    settings,
    calls,
    published,
  };
}

function projectedSettings(value: JsonValue): JsonValue {
  if (typeof value !== "object" || value === null || !("settings" in value)) {
    throw new TypeError("Expected settings");
  }
  return value.settings as JsonValue;
}

test("settings read projects the durable session settings without persisting", async (t) => {
  const { service, calls } = createHarness(t);
  const result = await service.getRuntimeSessionSettings("/workspace", "s1");
  assert.deepEqual(result, {
    settings: {
      sessionId: "s1",
      provider: "openai",
      model: "gpt-test",
      modelRouteId: "route-1",
      collaborationMode: "agent",
      orchestrationMode: "default",
      permissionMode: "ask",
      thinkingEffort: "off",
      thinkingEffortExplicit: false,
      reasoningLevels: ["off", "high"],
    },
  });
  assert.deepEqual(calls, []);
});

test("settings update persists the mode and publishes one revision", async (t) => {
  const { service, settings, calls, published } = createHarness(t);
  const result = await service.updateRuntimeSessionSettings({
    workspacePath: "/workspace",
    sessionId: "s1",
    collaborationMode: "plan",
  });
  assert.equal(settings.collaborationMode, "plan");
  assert.deepEqual(calls, [
    "revoke-network:s1",
    "flush",
    "revoke-grants:s1:/canonical",
    "invalidate:s1:任务权限模式已变化",
  ]);
  assert.deepEqual(published, [
    {
      workspacePath: "/canonical",
      sessionId: "s1",
      value: projectedSettings(result),
    },
  ]);
});

test("permission escalation revokes network and capability authority before publishing", async (t) => {
  const { service, settings, calls, published } = createHarness(t, "ask");
  await service.updateRuntimeSessionSettings({
    workspacePath: "/workspace",
    sessionId: "s1",
    permissionMode: "full-access",
  });
  assert.equal(settings.permissionMode, "full-access");
  assert.deepEqual(calls, [
    "revoke-network:s1",
    "flush",
    "revoke-grants:s1:/canonical",
    "invalidate:s1:任务权限模式已变化",
  ]);
  assert.equal(published.length, 1);
});

test("settings update rejects malformed modes before touching session state", async (t) => {
  const { service, calls } = createHarness(t);
  await assert.rejects(
    service.updateRuntimeSessionSettings({
      workspacePath: "/workspace",
      sessionId: "s1",
      collaborationMode: "invalid",
    }),
    (error: unknown) =>
      error instanceof RuntimeProtocolError && error.code === RUNTIME_ERROR_CODES.INVALID_PARAMS,
  );
  assert.deepEqual(calls, []);
});
