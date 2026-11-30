import assert from "node:assert/strict";
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  commitAtomicFile,
  writeFileAtomic,
  writeFileAtomicSync,
  writeJsonAtomic,
  writeJsonAtomicSync,
} from "@pico/storage";

/**
 * GOV-09 原子写 canonical commit 的崩溃点与清理语义。
 * rename 前/后失败、目录 fsync 失败、durability 与 mode 选项都在同一实现上验证；
 * 旧实现（无重试、无 fsync 选项、Desktop 自写 temp+rename）会在这些断言上失败。
 */

function injectedError(message: string, code = "EIO"): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function temporaryFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".tmp"));
}

function patchPromisesRename(
  t: test.TestContext,
  impl: (original: typeof fsp.rename) => typeof fsp.rename,
): void {
  const original = fsp.rename;
  t.mock.method(fsp, "rename", impl(original));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

function patchSyncRename(
  t: test.TestContext,
  impl: (original: typeof fs.renameSync) => typeof fs.renameSync,
): void {
  const original = fs.renameSync;
  t.mock.method(fs, "renameSync", impl(original));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

function temporaryRoot(t: test.TestContext, prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("writeJsonAtomic rename 失败：保留旧内容并清理临时文件", async (t) => {
  const root = temporaryRoot(t, "pico-atomic-async-rename-fail-");
  const target = join(root, "state", "document.json");
  await writeJsonAtomic(target, { revision: 1 });

  patchPromisesRename(t, () => async () => {
    throw injectedError("injected async rename failure");
  });

  await assert.rejects(writeJsonAtomic(target, { revision: 2 }), /injected async rename failure/u);
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { revision: 1 });
  assert.deepEqual(temporaryFiles(dirname(target)), []);
});

test("writeJsonAtomic rename 落地后抛错：目标已更新且无残留临时文件", async (t) => {
  const root = temporaryRoot(t, "pico-atomic-async-post-rename-");
  const target = join(root, "state", "document.json");
  await writeJsonAtomic(target, { revision: 1 });

  patchPromisesRename(t, (original) => async (src, dest) => {
    await original(src, dest);
    throw injectedError("injected post-rename failure");
  });

  await assert.rejects(writeJsonAtomic(target, { revision: 2 }), /injected post-rename failure/u);
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { revision: 2 });
  assert.deepEqual(temporaryFiles(dirname(target)), []);
});

test("writeJsonAtomicSync rename 失败：保留旧内容并清理临时文件", (t) => {
  const root = temporaryRoot(t, "pico-atomic-sync-rename-fail-");
  const target = join(root, "state", "document.json");
  writeJsonAtomicSync(target, { revision: 1 });

  patchSyncRename(t, () => () => {
    throw injectedError("injected sync rename failure");
  });

  assert.throws(
    () => writeJsonAtomicSync(target, { revision: 2 }),
    /injected sync rename failure/u,
  );
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { revision: 1 });
  assert.deepEqual(temporaryFiles(dirname(target)), []);
});

test("writeJsonAtomicSync rename 落地后抛错：目标已更新且无残留临时文件", (t) => {
  const root = temporaryRoot(t, "pico-atomic-sync-post-rename-");
  const target = join(root, "state", "document.json");
  writeJsonAtomicSync(target, { revision: 1 });

  patchSyncRename(t, (original) => (src, dest) => {
    original(src, dest);
    throw injectedError("injected sync post-rename failure");
  });

  assert.throws(
    () => writeJsonAtomicSync(target, { revision: 2 }),
    /injected sync post-rename failure/u,
  );
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { revision: 2 });
  assert.deepEqual(temporaryFiles(dirname(target)), []);
});

test("目录 fsync 失败在发布后上抛，文件保持新内容", (t) => {
  const root = temporaryRoot(t, "pico-atomic-directory-sync-fail-");
  const target = join(root, "state", "document.json");
  const originalFsyncSync = fs.fsyncSync;
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    if (fs.fstatSync(fd).isDirectory()) throw injectedError("injected directory fsync failure");
    originalFsyncSync(fd);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.throws(
    () => writeFileAtomicSync(target, "published payload"),
    /injected directory fsync failure/u,
  );
  assert.equal(readFileSync(target, "utf8"), "published payload");
  assert.deepEqual(temporaryFiles(dirname(target)), []);
});

test("durability: none 跳过文件与目录 fsync", (t) => {
  const root = temporaryRoot(t, "pico-atomic-durability-none-");
  const target = join(root, "state", "document.json");
  t.mock.method(fs, "fsyncSync", () => {
    throw injectedError("fsync must not run with durability: none");
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  writeFileAtomicSync(target, "payload", { durability: "none" });
  assert.equal(readFileSync(target, "utf8"), "payload");
});

test("瞬态 EBUSY rename 重试后成功（Windows 占用语义）", (t) => {
  const root = temporaryRoot(t, "pico-atomic-rename-retry-");
  const target = join(root, "state", "document.json");
  let attempts = 0;
  patchSyncRename(t, (original) => (src, dest) => {
    attempts += 1;
    if (attempts === 1) throw injectedError("injected busy rename", "EBUSY");
    original(src, dest);
  });

  writeFileAtomicSync(target, "payload");
  assert.equal(attempts, 2);
  assert.equal(readFileSync(target, "utf8"), "payload");
  assert.deepEqual(temporaryFiles(dirname(target)), []);
});

test(
  "显式 fileMode/directoryMode 应用到文件与目录",
  { skip: process.platform === "win32" },
  (t) => {
    const root = temporaryRoot(t, "pico-atomic-modes-");
    const target = join(root, "state", "document.json");
    writeFileAtomicSync(target, "payload", { fileMode: 0o640, directoryMode: 0o750 });
    assert.equal(statSync(target).mode & 0o777, 0o640);
    assert.equal(statSync(dirname(target)).mode & 0o777, 0o750);
  },
);

test("commitAtomicFile 尊重发布策略的 published/preserveTemporary 现场语义", async (t) => {
  const root = temporaryRoot(t, "pico-atomic-commit-preserve-");
  const target = join(root, "state", "document.json");
  await writeFileAtomic(target, "old");
  const temporary = join(root, "state", ".commit-candidate.tmp");
  await fsp.writeFile(temporary, "new");

  await assert.rejects(
    commitAtomicFile(temporary, target, {
      publish: async () => {
        throw Object.assign(injectedError("injected publish failure"), {
          published: true,
          preserveTemporary: true,
        });
      },
    }),
    /injected publish failure/u,
  );
  assert.equal(readFileSync(temporary, "utf8"), "new");
  assert.equal(readFileSync(target, "utf8"), "old");
  assert.deepEqual(temporaryFiles(dirname(target)), [".commit-candidate.tmp"]);
});

test("commitAtomicFile 发布失败默认清理临时文件", async (t) => {
  const root = temporaryRoot(t, "pico-atomic-commit-discard-");
  const target = join(root, "state", "document.json");
  await writeFileAtomic(target, "old");
  const temporary = join(root, "state", ".commit-candidate.tmp");
  await fsp.writeFile(temporary, "new");

  await assert.rejects(
    commitAtomicFile(temporary, target, {
      publish: async () => {
        throw injectedError("injected publish failure");
      },
    }),
    /injected publish failure/u,
  );
  assert.equal(readFileSync(target, "utf8"), "old");
  assert.deepEqual(temporaryFiles(dirname(target)), []);
});

test("writeFileAtomic async 与 sync 共享同一临时名与清理策略", async (t) => {
  const root = temporaryRoot(t, "pico-atomic-parity-");
  const asyncTarget = join(root, "state", "async.json");
  const syncTarget = join(root, "state", "sync.json");

  await writeFileAtomic(asyncTarget, "async payload");
  writeFileAtomicSync(syncTarget, "sync payload");

  assert.equal(readFileSync(asyncTarget, "utf8"), "async payload");
  assert.equal(readFileSync(syncTarget, "utf8"), "sync payload");
  assert.deepEqual(temporaryFiles(dirname(asyncTarget)), []);
});
