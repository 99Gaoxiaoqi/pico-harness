import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  PICO_ENV_KEYS,
  PICO_ENV_SCHEMA,
  PICO_ENV_SENSITIVE_KEYS,
  PLATFORM_ENV_KEYS,
  parsePicoEnv,
  type PicoEnvVarSpec,
} from "@pico/core/env";
import { SHELL_PATH_ENV } from "@pico/runtime/host-shell";

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * GOV-28：环境变量 schema 与 allowlist。
 *
 * 产品环境变量只在 `@pico/core/env` 声明；业务代码不得裸读未声明的
 * `process.env.<KEY>` / `process.env["KEY"]`。平台探测键（PATH/SystemRoot 等）
 * 允许直读，但必须在 PLATFORM_ENV_KEYS 登记。动态按键访问只允许在下列
 * 明确的组合根/透传模块中使用。
 */
const DYNAMIC_ENV_ACCESS_ALLOWLIST: Readonly<Record<string, string>> = {
  "packages/runtime/src/minimal-child-process-env.ts":
    "构建最小子进程环境时必须遍历进程环境后按白名单筛选",
  "packages/pico-host/src/workspace-registration.ts": "git 发现需要透传非 GIT_* 的进程环境",
};

const DECLARED_ENV_KEYS: ReadonlySet<string> = new Set([...PICO_ENV_KEYS, ...PLATFORM_ENV_KEYS]);

interface EnvAccess {
  readonly file: string;
  readonly line: number;
  readonly key: string;
  readonly kind: "key" | "dynamic";
}

async function productionSourceFiles(): Promise<string[]> {
  const files: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        await visit(path);
      } else if (
        /\.[cm]?tsx?$/u.test(entry.name) &&
        !entry.name.endsWith(".d.ts") &&
        !entry.name.includes(".generated.")
      ) {
        files.push(path);
      }
    }
  };
  await visit(join(REPOSITORY_ROOT, "src"));
  for (const group of ["packages", "apps"] as const) {
    for (const entry of await readdir(join(REPOSITORY_ROOT, group), { withFileTypes: true })) {
      if (entry.isDirectory()) await visit(join(REPOSITORY_ROOT, group, entry.name, "src"));
    }
  }
  return files;
}

function lineNumber(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function collectEnvAccesses(file: string, source: string): EnvAccess[] {
  const accesses: EnvAccess[] = [];
  const push = (index: number, key: string, kind: EnvAccess["kind"]): void => {
    const rest = source.slice(index);
    // `process.env.KEY = value` 是组合根写入，不是读取。
    if (/^\s*=(?!=)/u.test(rest)) return;
    accesses.push({ file, line: lineNumber(source, index), key, kind });
  };

  for (const match of source.matchAll(/\bprocess\.env\.([A-Za-z_$][A-Za-z0-9_$]*)/gu)) {
    push(match.index, match[1]!, "key");
  }
  for (const match of source.matchAll(/\bprocess\.env\[([^\]]*)\]/gu)) {
    const expression = match[1]!.trim();
    const literal = /^(["'])([^"']+)\1$/u.exec(expression);
    if (literal) push(match.index, literal[2]!, "key");
    else push(match.index, "<dynamic>", "dynamic");
  }
  for (const match of source.matchAll(/\bObject\.(?:entries|keys|values)\(\s*process\.env\b/gu)) {
    push(match.index, "<dynamic-object>", "dynamic");
  }
  for (const match of source.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*process\.env\b/gu)) {
    for (const binding of match[1]!.split(",")) {
      const name = binding.split(":")[0]!.trim();
      if (name) push(match.index, name, "key");
    }
  }
  return accesses;
}

test("schema 是唯一权威：解析结果与声明键一一对应", () => {
  const parsed = parsePicoEnv({});
  assert.deepEqual(Object.keys(parsed).sort(), [...PICO_ENV_KEYS].sort());
  for (const key of PICO_ENV_KEYS) {
    assert.equal(typeof PICO_ENV_SCHEMA[key].description, "string");
    assert.ok(PICO_ENV_SCHEMA[key].description.length > 0, `${key} 缺少说明`);
  }
  assert.equal(SHELL_PATH_ENV, "PICO_SHELL_PATH");
});

test("默认值与空值语义", () => {
  const parsed = parsePicoEnv({
    PICO_HOME: "   ",
    PICO_FILE_HISTORY_DIR: "",
    LOG_LEVEL: "",
    PICO_GATEWAY_BUILD_ID: " build-1 ",
  });
  assert.equal(parsed.PICO_HOME, undefined);
  assert.equal(parsed.PICO_FILE_HISTORY_DIR, undefined);
  assert.equal(parsed.LOG_LEVEL, "info");
  assert.equal(parsed.PICO_PERSISTENCE, true);
  assert.equal(parsed.PICO_GATEWAY_BUILD_ID, "build-1");
});

test("非法值不抛错，按未设置或默认值处理", () => {
  const parsed = parsePicoEnv({
    PICO_GATEWAY_SUPERVISION_GENERATION: "not-a-number",
    LOG_LEVEL: "verbose",
  });
  assert.equal(parsed.PICO_GATEWAY_SUPERVISION_GENERATION, undefined);
  assert.equal(parsed.LOG_LEVEL, "info");
});

test("flag / presence / truthy / defaultOn 语义", () => {
  assert.equal(parsePicoEnv({ PICO_XATTR_HELPER_ONLY: "1" }).PICO_XATTR_HELPER_ONLY, true);
  assert.equal(parsePicoEnv({ PICO_XATTR_HELPER_ONLY: "0" }).PICO_XATTR_HELPER_ONLY, false);
  assert.equal(parsePicoEnv({ TUI_DEBUG: "0" }).TUI_DEBUG, true);
  assert.equal(parsePicoEnv({ TUI_DEBUG: "" }).TUI_DEBUG, false);
  assert.equal(parsePicoEnv({ PICO_TRACE: "ON" }).PICO_TRACE, true);
  assert.equal(parsePicoEnv({ PICO_TRACE: "0" }).PICO_TRACE, false);
  assert.equal(parsePicoEnv({ PICO_PERSISTENCE: "0" }).PICO_PERSISTENCE, false);
  assert.equal(parsePicoEnv({ PICO_PERSISTENCE: "anything" }).PICO_PERSISTENCE, true);
});

test("敏感键有显式标记，解析不记录日志", async () => {
  assert.deepEqual([...PICO_ENV_SENSITIVE_KEYS].sort(), [
    "LLM_API_KEY",
    "LLM_API_KEYS",
    "SEARCH_API_KEY",
  ]);
  for (const key of PICO_ENV_SENSITIVE_KEYS) {
    assert.equal((PICO_ENV_SCHEMA[key] as PicoEnvVarSpec).sensitive, true);
  }
  const source = await readFile(join(REPOSITORY_ROOT, "packages/core/src/env.ts"), "utf8");
  assert.doesNotMatch(source, /\bconsole\./u);
  assert.doesNotMatch(source, /\bprocess\.env\s*[.[]/u);
});

test("生产源码只读取已声明环境变量", async () => {
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  for (const file of await productionSourceFiles()) {
    const relativePath = relative(REPOSITORY_ROOT, file).replaceAll("\\", "/");
    seenFiles.add(relativePath);
    const source = await readFile(file, "utf8");
    for (const access of collectEnvAccesses(relativePath, source)) {
      if (access.kind === "dynamic") {
        if (!Object.hasOwn(DYNAMIC_ENV_ACCESS_ALLOWLIST, relativePath)) {
          violations.push(
            `${access.file}:${access.line} 动态访问 process.env（${access.key}）未登记 allowlist`,
          );
        }
        continue;
      }
      if (!DECLARED_ENV_KEYS.has(access.key)) {
        violations.push(`${access.file}:${access.line} 未声明环境变量 ${access.key}`);
      }
    }
  }
  assert.deepEqual([...violations].sort(), []);
});

test("动态访问 allowlist 不含失效条目", async () => {
  for (const [relativePath, reason] of Object.entries(DYNAMIC_ENV_ACCESS_ALLOWLIST)) {
    assert.ok(reason.length > 0, `${relativePath} 缺少 allowlist 理由`);
    await access(join(REPOSITORY_ROOT, relativePath));
  }
});
