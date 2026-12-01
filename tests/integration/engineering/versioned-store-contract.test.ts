import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

const repositoryRoot = resolve(import.meta.dirname, "../../..");

function source(relativePath: string): string {
  return readFileSync(join(repositoryRoot, relativePath), "utf8");
}

function count(text: string, pattern: RegExp): number {
  return [...text.matchAll(pattern)].length;
}

const MIGRATED_STORES = [
  "apps/desktop/src/main/preferences.ts",
  "apps/desktop/src/main/window-state.ts",
  "packages/storage/src/workspace-trust-store.ts",
  "packages/pico-host/src/user-mcp-config-store.ts",
  "packages/pico-host/src/hooks/trust/store.ts",
  "packages/pico-host/src/plugins/plugin-trust.ts",
] as const;

/**
 * GOV-11：配置 Store 只保留 schema/迁移/业务校验，文件发布统一走
 * VersionedJsonStore（内部 canonical commit）。这里锁住“Store 不再自写
 * temp+rename”的结构，避免再次长出平行持久化实现。
 */
test("版本化配置 Store 不再自写 rename 或临时文件", () => {
  for (const file of MIGRATED_STORES) {
    const text = source(file);
    assert.equal(count(text, /\brename\s*\(/gu), 0, `${file}: rename(`);
    assert.equal(count(text, /\.tmp\b/gu), 0, `${file}: .tmp`);
    assert.match(text, /VersionedJsonStore/u, `${file}: VersionedJsonStore`);
    assert.equal(count(text, /\bJSON\.parse\s*\(/gu), 0, `${file}: JSON.parse(`);
  }
});

test("remote-gateway 保留敏感包装，但底层发布走 canonical commit", () => {
  const gateway = source("packages/remote-gateway/src/state.ts");
  assert.equal(count(gateway, /\brename\s*\(/gu), 0);
  assert.equal(count(gateway, /\.tmp\b/gu), 0);
  assert.match(gateway, /writeFileAtomic/u);
  assert.match(gateway, /protectWindowsPath/u);
  assert.match(gateway, /assertSafePath/u);
});

test("user-config 保留 revision/CAS 与 Windows 重试，但不再自写 rename", () => {
  const userConfig = source("packages/pico-host/src/config/user-config-store.ts");
  assert.equal(count(userConfig, /\brename\s*\(/gu), 0);
  assert.match(userConfig, /renameWithTransientRetry/u);
  assert.match(userConfig, /syncDirectory/u);
});

test("只有 canonical 原语可以持有 rename", () => {
  const primitive = source("packages/storage/src/versioned-json-store.ts");
  assert.equal(count(primitive, /\brename\s*\(/gu), 0);
  assert.match(primitive, /writeFileAtomic/u);
  assert.match(primitive, /quarantineCorruptJson/u);
  const canonical = source("packages/storage/src/atomic-json.ts");
  assert.ok(count(canonical, /\brename\s*\(/gu) > 0);
});
