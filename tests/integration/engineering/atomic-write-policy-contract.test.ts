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

/**
 * GOV-10：策略层只负责权限/路径/元数据/平台策略，发布统一调用 GOV-09 的
 * canonical commit。这里用结构断言锁住分层，防止再次长出平行的 temp+rename 写序列。
 */
test("secure-file 只通过 canonical writeFileAtomic 发布", () => {
  const secure = source("packages/storage/src/secure-file.ts");
  assert.match(secure, /from "\.\/atomic-json\.js"/u);
  assert.equal(count(secure, /\bwriteFileAtomic\s*\(/gu), 2);
  assert.equal(count(secure, /\brename\s*\(/gu), 0);
  assert.equal(count(secure, /\bwriteFile\s*\(/gu), 0);
  assert.equal(count(secure, /\bopen\s*\(/gu), 0);
  assert.equal(count(secure, /\brandomBytes\s*\(/gu), 0);
});

test("workspace 策略层只调用一次 commitAtomicFile 并注入平台发布策略", () => {
  const workspace = source("packages/pico-host/src/atomic-workspace-file.ts");
  assert.equal(count(workspace, /\bcommitAtomicFile\s*\(/gu), 1);
  assert.equal(count(workspace, /\brename\s*\(/gu), 0);
  assert.equal(count(workspace, /\bwriteFile\s*\(/gu), 0);
  assert.doesNotMatch(workspace, /WindowsAtomicPublicationError/u);
  // Windows 只作为 publish/discard 策略注入，不复制写序列。
  assert.match(workspace, /publish: async \(temporary: string, target: string\)/u);
  assert.match(workspace, /discard: async \(temporary: string\)/u);
});

test("windows-atomic-file 仅保留 DACL/备份发布策略", () => {
  const windows = source("packages/pico-host/src/windows-atomic-file.ts");
  assert.equal(count(windows, /\bwriteFile\s*\(/gu), 0);
  assert.equal(count(windows, /\bfsync\w*\s*\(/gu), 0);
  assert.match(windows, /export async function publishWindowsAtomicFile/u);
  assert.match(windows, /export async function discardWindowsAtomicTemporary/u);
});

test("canonical 模块暴露 commit 策略接口", () => {
  const canonical = source("packages/storage/src/atomic-json.ts");
  assert.match(canonical, /export interface AtomicCommitStrategy/u);
  assert.match(canonical, /export async function commitAtomicFile/u);
  assert.match(canonical, /export interface AtomicFileWriteOptions/u);
});
