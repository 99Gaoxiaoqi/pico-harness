import assert from "node:assert/strict";
import fsp, { mkdtemp, readdir, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createDesktopPreferences,
  DesktopPreferencesStore,
} from "../../../apps/desktop/src/main/preferences.js";

/**
 * GOV-09：Desktop 偏好写入必须走 canonical 原子 commit。
 * 旧的自写 temp+rename 在 rename 失败时会把 `preferences.json.tmp` 留在
 * userData 目录，这里用失败注入锁住“无临时残留 + 旧值完好”的行为。
 */
test("preferences 写入失败不遗留临时文件，旧值保持可读", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pico-desktop-preferences-atomic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new DesktopPreferencesStore(root);
  await store.write(createDesktopPreferences(true));

  t.mock.method(fsp, "rename", async () => {
    throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await assert.rejects(store.write(createDesktopPreferences(false)), /injected rename failure/u);
  assert.deepEqual(await new DesktopPreferencesStore(root).read(), createDesktopPreferences(true));
  assert.deepEqual(
    (await readdir(root)).filter((name) => name.endsWith(".tmp")),
    [],
  );
});
