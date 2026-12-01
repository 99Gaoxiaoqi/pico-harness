import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { LogLevel, Logger } from "@pico/core/logging";
import { createConsoleLogger, silentLogger } from "@pico/core/logging";
import { logger as hostLogger } from "@pico/pico-host/logger";

const REPOSITORY_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * GOV-29：日志端口与 console 收敛。
 *
 * 生产代码只允许通过 Logger 端口或 CLI Reporter 输出；下列入口兜底/产品输出
 * 保留 console，新增裸 console 必须显式登记。
 */
const CONSOLE_ALLOWLIST: Readonly<Record<string, string>> = {
  "apps/desktop/src/main/index.ts": "Electron 启动失败兜底，早于 application/logger 初始化",
  "packages/cli/src/terminal-reporter.ts": "CLI 面向用户的产品输出（Reporter）",
  "packages/remote-gateway/src/cli.ts": "CLI 产品输出 stdout",
  "packages/remote-relay/src/cli.ts": "CLI 产品输出 stdout",
  "packages/runtime-host/src/candidate-main.ts": "runtime-host 启动失败兜底",
};

const CONSOLE_CALL = /\bconsole\.(?:log|error|warn|info|debug|trace)\s*\(/gu;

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

function captureSink(): {
  readonly lines: string[];
  readonly sink: { error: (line?: unknown) => void };
} {
  const lines: string[] = [];
  return {
    lines,
    sink: {
      error: (line?: unknown) => {
        lines.push(String(line));
      },
    },
  };
}

test("text adapter 输出前缀、级别与结构化上下文", () => {
  const { lines, sink } = captureSink();
  const logger = createConsoleLogger(sink, { prefix: "pico-test" });
  logger.warn({ tool: "write_file", count: 2 }, "tool failed");
  logger.error("plain failure");
  assert.deepEqual(lines, [
    "pico-test [warn] tool failed tool=write_file count=2",
    "pico-test [error] plain failure",
  ]);
});

test("JSON adapter 每条记录一行且包含 logger/level/msg/context", () => {
  const { lines, sink } = captureSink();
  const logger = createConsoleLogger(sink, { prefix: "pico-test", json: true });
  logger.info({ sessionId: "s1" }, "started");
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]!), {
    sessionId: "s1",
    logger: "pico-test",
    level: "info",
    msg: "started",
  });
});

test("minimumLevel 过滤低级别并忽略不可序列化上下文", () => {
  const { lines, sink } = captureSink();
  const logger = createConsoleLogger(sink, { minimumLevel: "warn", json: true });
  logger.debug("hidden");
  logger.info({ value: 1 }, "hidden too");
  const circular: Record<string, unknown> = {};
  circular["self"] = circular;
  logger.error({ circular }, "survives");
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).msg, "survives");
  assert.equal(JSON.parse(lines[0]!).context, "[Unserializable]");
});

test("silentLogger 与 pico-host pino 都满足 Logger 端口", () => {
  const silent: Logger = silentLogger;
  for (const level of ["debug", "info", "warn", "error"] as const satisfies readonly LogLevel[]) {
    assert.equal(typeof silent[level], "function");
  }
  for (const level of ["debug", "info", "warn", "error"] as const satisfies readonly LogLevel[]) {
    assert.equal(typeof hostLogger[level], "function");
  }
});

test("生产代码不裸用 console（除登记的产品输出/启动兜底）", async () => {
  const violations: string[] = [];
  for (const file of await productionSourceFiles()) {
    const relativePath = relative(REPOSITORY_ROOT, file).replaceAll("\\", "/");
    if (Object.hasOwn(CONSOLE_ALLOWLIST, relativePath)) continue;
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(CONSOLE_CALL)) {
      const line = source.slice(0, match.index).split("\n").length;
      violations.push(`${relativePath}:${line} 裸用 console`);
    }
  }
  assert.deepEqual([...violations].sort(), []);
});

test("console allowlist 文件存在且带理由", async () => {
  for (const [relativePath, reason] of Object.entries(CONSOLE_ALLOWLIST)) {
    assert.ok(reason.length > 0, `${relativePath} 缺少理由`);
    await readFile(join(REPOSITORY_ROOT, relativePath), "utf8");
  }
});
