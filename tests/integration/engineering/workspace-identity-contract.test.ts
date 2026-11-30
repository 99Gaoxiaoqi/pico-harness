import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { canonicalizeWorkspacePath } from "../../../packages/storage/src/workspace-path.js";

/**
 * GOV-19：工作区身份与路径命名收敛。
 *
 * 结构断言锁死“只有一个物理身份实现”；旧实现（storage 同步版 + host 异步同名版 +
 * Desktop `normalizeWorkspacePath` + host `sessionEntryKey` 适配）会在此失败。
 */

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const sourceRoots = ["src", "packages", "apps"];

function sourceFiles(directory: string): string[] {
  const entries = readdirSync(directory);
  return entries.flatMap((entry) => {
    const path = join(directory, entry);
    if (entry === "node_modules" || entry === "dist" || entry === ".git") return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/u.test(entry) ? [path] : [];
  });
}

function sourceTexts(): { readonly file: string; readonly source: string }[] {
  return sourceRoots.flatMap((root) =>
    sourceFiles(join(repositoryRoot, root)).map((file) => ({
      file,
      source: readFileSync(file, "utf8"),
    })),
  );
}

test("全仓只有一个 canonicalizeWorkspacePath 物理身份实现", () => {
  const definitions = sourceTexts()
    .filter(({ source }) => /\b(?:function|const|let)\s+canonicalizeWorkspacePath\b/u.test(source))
    .map(({ file }) => file);
  assert.deepEqual(definitions, [
    join(repositoryRoot, "packages", "storage", "src", "workspace-path.ts"),
  ]);
});

test("工作区身份不再有第三种归一化与 sessionEntryKey 适配", () => {
  const hits = sourceTexts().flatMap(({ file, source }) => [
    ...(/\bnormalizeWorkspacePath\b/u.test(source) ? [`normalizeWorkspacePath: ${file}`] : []),
    ...(/\bsessionEntryKey\b/u.test(source) ? [`sessionEntryKey: ${file}`] : []),
  ]);
  assert.deepEqual(hits, []);
});

test("canonical identity 覆盖 realpath、冗余分隔符与 NFC", () => {
  const fixture = mkdtempSync(join(tmpdir(), "pico-workspace-identity-"));
  try {
    const directory = join(fixture, "Workspace");
    mkdirSync(directory);
    const canonical = canonicalizeWorkspacePath(directory);
    assert.equal(canonicalizeWorkspacePath(realpathSync.native(directory)), canonical);
    assert.equal(canonicalizeWorkspacePath(`${directory}${sep}.`), canonical);
    assert.equal(canonicalizeWorkspacePath(`${directory}${sep}${sep}`), canonical);

    const composed = join(fixture, "caf\u00e9");
    const decomposed = join(fixture, "cafe\u0301");
    assert.equal(canonicalizeWorkspacePath(composed), canonicalizeWorkspacePath(decomposed));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("Windows 身份大小写折叠", (t) => {
  if (process.platform !== "win32") {
    t.diagnostic("大小写折叠只在 win32 生效");
    return;
  }
  const fixture = mkdtempSync(join(tmpdir(), "pico-workspace-case-"));
  try {
    const directory = join(fixture, "MixedCase");
    mkdirSync(directory);
    assert.equal(
      canonicalizeWorkspacePath(directory),
      canonicalizeWorkspacePath(directory.toUpperCase()),
    );
    assert.equal(
      canonicalizeWorkspacePath(directory),
      canonicalizeWorkspacePath(directory.toLowerCase()),
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
