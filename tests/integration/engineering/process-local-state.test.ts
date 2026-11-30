import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * GOV-33：模块级可变 Map/Set 是进程内共享状态，必须显式声明其一：
 * - `@process-local-cache`：可丢失，注释必须给出从 durable 源重建的路径；
 * - `@process-local-lock`：只做进程内串行化，不承载业务事实；
 * - `@durable-authority`：进程内视图，但事实权威在持久化存储/租约。
 * 新增状态请直接加标记；确需豁免的条目在此逐条登记并说明理由。
 */
const PROCESS_LOCAL_STATE_WHITELIST: readonly string[] = [
  // 不可变空集合哨兵：只作为 ReadonlySet 默认参数，从未被写入。
  "packages/runtime/src/bash-hardline.ts#EMPTY_STRING_SET",
];

const MARKER_PATTERN = /@process-local-(?:cache|lock)\b|@durable-authority\b/u;
const STATEFUL_COLLECTION =
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*new\s+(?:Map|Set|WeakMap|WeakSet)\b(.*)$/u;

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

/** Empty `new Map()` / `new Map<...>()` declarations are mutable; literal-seeded ones are constants. */
function isMutableCollection(
  lines: readonly string[],
  declarationIndex: number,
  rest: string,
): boolean {
  const source = [rest, ...lines.slice(declarationIndex + 1, declarationIndex + 64)].join("\n");
  const withoutTypeArguments = source.replace(/^\s*<[^>]*>/u, "");
  const open = withoutTypeArguments.indexOf("(");
  if (open === -1) return true;
  let depth = 0;
  for (let index = open; index < withoutTypeArguments.length; index += 1) {
    const character = withoutTypeArguments[index];
    if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return withoutTypeArguments.slice(open + 1, index).trim() === "";
    }
  }
  // 未在窗口内闭合说明是跨多行的大型字面量初始化，视为常量。
  return false;
}

function hasClassificationMarker(lines: readonly string[], declarationIndex: number): boolean {
  if (MARKER_PATTERN.test(lines[declarationIndex] ?? "")) return true;
  for (let index = declarationIndex - 1; index >= 0 && index >= declarationIndex - 8; index -= 1) {
    const line = lines[index] ?? "";
    if (!/^\s*(?:\/\/|\/\*|\*)/u.test(line) && line.trim() !== "") return false;
    if (MARKER_PATTERN.test(line)) return true;
  }
  return false;
}

test("模块级可变 Map/Set 必须声明进程级状态分类标记", async () => {
  const violations: string[] = [];
  const observedKeys: string[] = [];
  for (const root of await sourceRoots()) {
    let files: string[];
    try {
      files = await productionSourceFiles(root);
    } catch {
      continue;
    }
    for (const file of files) {
      const relativeFile = relative(REPOSITORY_ROOT, file).split("\\").join("/");
      const lines = (await readFile(file, "utf8")).split(/\r?\n/u);
      lines.forEach((line, index) => {
        const match = STATEFUL_COLLECTION.exec(line);
        if (!match) return;
        const [, name, rest] = match;
        if (!isMutableCollection(lines, index, rest ?? "")) return;
        const key = `${relativeFile}#${name}`;
        observedKeys.push(key);
        if (PROCESS_LOCAL_STATE_WHITELIST.includes(key)) return;
        if (!hasClassificationMarker(lines, index)) violations.push(`${key}:${index + 1}`);
      });
    }
  }
  for (const whitelisted of PROCESS_LOCAL_STATE_WHITELIST) {
    if (!observedKeys.includes(whitelisted)) {
      violations.push(`dead-whitelist-entry:${whitelisted}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    "模块级 Map/Set 必须标注 @process-local-cache / @process-local-lock / @durable-authority",
  );
});
