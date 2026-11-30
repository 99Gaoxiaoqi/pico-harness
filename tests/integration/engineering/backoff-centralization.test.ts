import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * GOV-07：退避/重试计算统一到 `@pico/core` 的 `computeBackoffDelay`。
 * 任何新增的 `2 **` / `Math.pow(2, ...)` 退避字面量都必须在此逐条登记，
 * 否则平行实现会重新长出各自的封顶与抖动语义。
 */
const BACKOFF_EXPONENT_BASELINE: readonly string[] = [];

const EXPONENT_BACKOFF = /\b2\s*\*\*|Math\.pow\(\s*2\b/u;

async function productionSourceFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      files.push(...(await productionSourceFiles(path)));
    } else if (
      /\.[cm]?tsx?$/u.test(entry.name) &&
      !entry.name.endsWith(".d.ts") &&
      !entry.name.includes(".generated.")
    ) {
      files.push(path);
    }
  }
  return files;
}

async function sourceRoots(): Promise<string[]> {
  const roots = [join(REPOSITORY_ROOT, "src")];
  for (const group of ["packages", "apps"] as const) {
    const groupDirectory = join(REPOSITORY_ROOT, group);
    for (const entry of await readdir(groupDirectory, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(groupDirectory, entry.name, "src"));
    }
  }
  return roots;
}

test("退避指数计算只允许出现在 core computeBackoffDelay 内", async () => {
  const violations: string[] = [];
  for (const root of await sourceRoots()) {
    let files: string[];
    try {
      files = await productionSourceFiles(root);
    } catch {
      continue;
    }
    for (const file of files) {
      const relativeFile = relative(REPOSITORY_ROOT, file).split("\\").join("/");
      const lines = (await readFile(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (EXPONENT_BACKOFF.test(line)) {
          violations.push(`${relativeFile}:${index + 1}`);
        }
      });
    }
  }
  assert.deepEqual(
    violations,
    [...BACKOFF_EXPONENT_BASELINE],
    "退避指数必须通过 core computeBackoffDelay 计算；新增字面量请在 BACKOFF_EXPONENT_BASELINE 逐条登记",
  );
});
