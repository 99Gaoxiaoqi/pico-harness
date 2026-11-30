import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { isRecord } from "@pico/core/json";
import {
  VersionedJsonStore,
  VersionedJsonRevisionConflictError,
  type VersionedJsonStoreOptions,
} from "@pico/storage";

interface Document {
  readonly version: 1;
  readonly values: readonly string[];
}

function decodeDocument(value: unknown): Document {
  if (!isRecord(value) || value["version"] !== 1 || !Array.isArray(value["values"])) {
    throw new Error("document 无效");
  }
  return { version: 1, values: value["values"].map((entry) => String(entry)) };
}

function emptyDocument(): Document {
  return { version: 1, values: [] };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function temporaryRoot(t: test.TestContext, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function temporaryFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".tmp"));
}

function createStore(
  root: string,
  overrides: Partial<VersionedJsonStoreOptions<Document>> = {},
): VersionedJsonStore<Document> {
  return new VersionedJsonStore<Document>({
    filePath: join(root, "state", "document.json"),
    decode: decodeDocument,
    empty: emptyDocument,
    ...overrides,
  });
}

test("缺失文件返回 empty 且 revision 为空串哈希", async (t) => {
  const root = temporaryRoot(t, "pico-versioned-missing-");
  const store = createStore(root);
  const snapshot = await store.read();
  assert.deepEqual(snapshot.value, emptyDocument());
  assert.equal(snapshot.revision, sha256(""));
  assert.equal(snapshot.raw, undefined);
});

test("空文件与合法文件共享同一读路径", async (t) => {
  const root = temporaryRoot(t, "pico-versioned-empty-");
  const path = join(root, "state", "document.json");
  const store = createStore(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  assert.deepEqual((await store.read()).value, emptyDocument());

  await store.write({ version: 1, values: ["a"] });
  const raw = readFileSync(path, "utf8");
  assert.equal(raw, `${JSON.stringify({ version: 1, values: ["a"] }, null, 2)}\n`);
  const snapshot = await store.read();
  assert.deepEqual(snapshot.value, { version: 1, values: ["a"] });
  assert.equal(snapshot.revision, sha256(raw));
  assert.equal(snapshot.raw, raw);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dirname(path)).mode & 0o777, 0o700);
  }
});

test("update 串行应用并支持 expectedRevision 冲突检测", async (t) => {
  const root = temporaryRoot(t, "pico-versioned-update-");
  const store = createStore(root);
  const initial = await store.read();

  await assert.rejects(
    store.update((value) => value, { expectedRevision: "stale" }),
    (error: unknown) =>
      error instanceof VersionedJsonRevisionConflictError &&
      error.expectedRevision === "stale" &&
      error.actualRevision === initial.revision,
  );
  assert.deepEqual((await store.read()).value, emptyDocument());

  await Promise.all([
    store.update((value) => ({ ...value, values: [...value.values, "a"] })),
    store.update((value) => ({ ...value, values: [...value.values, "b"] })),
  ]);
  assert.deepEqual((await store.read()).value, { version: 1, values: ["a", "b"] });
});

test("写失败保留旧文件并清理临时文件", async (t) => {
  const root = temporaryRoot(t, "pico-versioned-atomic-");
  const store = createStore(root);
  await store.write({ version: 1, values: ["old"] });

  t.mock.method(fsp, "rename", async () => {
    throw Object.assign(new Error("injected rename failure"), { code: "EIO" });
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  await assert.rejects(store.write({ version: 1, values: ["new"] }), /injected rename failure/u);
  const path = join(root, "state", "document.json");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, values: ["old"] });
  assert.deepEqual(temporaryFiles(dirname(path)), []);
});

test("quarantine 移动损坏文件并写入诊断，随后回落到 empty", async (t) => {
  const root = temporaryRoot(t, "pico-versioned-quarantine-");
  const path = join(root, "state", "document.json");
  const store = createStore(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{not-json");

  await assert.rejects(store.read(), /JSON 已损坏/u);
  const quarantined = await store.quarantine({ reason: "test" });
  assert.ok(quarantined);
  assert.equal(quarantined.originalPath, path);
  assert.equal(fs.existsSync(path), false);
  const diagnostic = JSON.parse(readFileSync(quarantined.diagnosticPath, "utf8"));
  assert.equal(diagnostic.reason, "test");
  assert.deepEqual((await store.read()).value, emptyDocument());
  assert.equal(await store.quarantine(), undefined);
});

test("onInvalid: fallback 与 quarantine 处理损坏内容", async (t) => {
  const root = temporaryRoot(t, "pico-versioned-invalid-");
  const path = join(root, "state", "document.json");
  mkdirSync(dirname(path), { recursive: true });

  const fallback = createStore(root, { onInvalid: "fallback" });
  writeFileSync(path, JSON.stringify({ version: 2, values: [] }));
  assert.deepEqual((await fallback.read()).value, emptyDocument());

  const quarantining = createStore(root, { onInvalid: "quarantine" });
  writeFileSync(path, JSON.stringify({ version: 2, values: [] }));
  assert.deepEqual((await quarantining.read()).value, emptyDocument());
  assert.equal(fs.existsSync(path), false);
  const corrupt = readdirSync(dirname(path)).filter(
    (name) => name.includes(".corrupt.") && !name.endsWith(".diagnostic.json"),
  );
  assert.equal(corrupt.length, 1);
});
