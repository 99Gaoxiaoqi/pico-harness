import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { join, resolve } from "node:path";
import {
  CLI_HOST_IMPORT_ALLOWLIST,
  resolveWorkspaceSpecifier,
  scanArchitectureBoundaries,
  scanBoundaryExceptionIntegrity,
  scanCanonicalPrimitiveRedefinitions,
  scanCliHostImports,
  scanCrossCuttingDefinitions,
  scanHandwrittenTimeoutPrimitives,
  scanPackageIndexSelfImports,
  scanTypeScriptValueImportCycles,
  scanValueCycleExceptionIntegrity,
  scanWorkspacePackageBoundaries,
} from "../../../scripts/check-architecture-boundaries.mjs";

const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../../..");
const checker = resolve(repositoryRoot, "scripts/check-architecture-boundaries.mjs");

test("workspace package gate checks bare, erased, dynamic and source-escape dependencies", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-workspace-boundaries-", {
    "packages/runtime/package.json": JSON.stringify({ dependencies: { "@pico/core": "*" } }),
    "packages/runtime/src/valid.ts": 'export type { Message } from "@pico/core";\n',
    "packages/runtime/src/invalid.ts": [
      'import type { Session } from "@pico/pico-host/session";',
      'export const load = () => import("@pico/cli/main");',
      'export type Store = import("@pico/storage").Store;',
      'export { legacy } from "../../../src/legacy.js";',
    ].join("\n"),
    "src/legacy.ts": "export const legacy = 1;\n",
  });
  assert.deepEqual(
    scanWorkspacePackageBoundaries({ repositoryRoot: fixtureRoot })
      .map(({ rule }) => rule)
      .sort(),
    [
      "workspace-package-reverse-dependency",
      "workspace-package-reverse-dependency",
      "workspace-package-source-escape",
      "workspace-package-undeclared-dependency",
    ],
  );
  assert.deepEqual(scanWorkspacePackageBoundaries({ repositoryRoot }), []);
});

test("architecture boundary gate passes only with no current violations and prints exception owners", async () => {
  const result = await execFileAsync(process.execPath, [checker], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });

  assert.match(result.stdout, /没有逆依赖/);
  assert.match(result.stdout, /发现 0 条受控边界记录/);
  // GOV-17 已决策：CLI→host 例外清零，只保留分类 allowlist（ADR-0016）。
  assert.doesNotMatch(result.stdout, /已知边界例外/);
  assert.match(result.stdout, /CLI→host 分类 allowlist \(5\)/);
  assert.match(result.stdout, /connection: @pico\/pico-host\/local-runtime-client/);
  // GOV-03 已闭环：值循环例外清零，自引用/循环门禁直接失败。
  assert.doesNotMatch(result.stdout, /已知值循环例外/);
  assert.doesNotMatch(result.stdout, /GOV-16/);
  assert.doesNotMatch(
    result.stderr,
    /src\/engine\/loop\.ts -> src\/runtime\/runtime-run\.ts/,
    "AgentEngine must consume the engine-owned Runtime port instead of RuntimeRun directly",
  );
});

test("architecture cycle gate rejects direct TypeScript value import cycles", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-value-cycle-direct-", {
    "src/engine/a.ts": 'import { b } from "./b.js"; export const a = b;\n',
    "src/engine/b.ts": 'export { a } from "./a.js"; export const b = 1;\n',
  });

  assert.deepEqual(scanTypeScriptValueImportCycles({ repositoryRoot: fixtureRoot }), [
    {
      rule: "typescript-value-import-cycle",
      source: "src/engine/a.ts",
      target: "src/engine/a.ts -> src/engine/b.ts -> src/engine/a.ts",
    },
  ]);
});

test("architecture cycle gate resolves package self-references through exports", async (context) => {
  // 同包 `@pico/cli` 自引用必须解析到 packages/cli/src/index.ts 并进入 SCC；
  // 旧实现只解析相对说明符，因此这个环完全不可见。
  const fixtureRoot = await createArchitectureFixture(context, "pico-value-cycle-self-", {
    "packages/widget/package.json": JSON.stringify({
      name: "@pico/widget",
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./session-args": {
          types: "./dist/session-args.d.ts",
          import: "./dist/session-args.js",
        },
      },
    }),
    "packages/widget/src/session-args.ts":
      'import { parse } from "@pico/widget"; export const parseWidgetArguments = parse;\n',
    "packages/widget/src/index.ts": 'export * from "./session-args.js";\n',
  });

  assert.equal(
    resolveWorkspaceSpecifier("@pico/widget", { repositoryRoot: fixtureRoot }),
    join(fixtureRoot, "packages/widget/src/index.ts"),
  );
  assert.deepEqual(scanTypeScriptValueImportCycles({ repositoryRoot: fixtureRoot }), [
    {
      rule: "typescript-value-import-cycle",
      source: "packages/widget/src/index.ts",
      target:
        "packages/widget/src/index.ts -> packages/widget/src/session-args.ts -> packages/widget/src/index.ts",
    },
  ]);
});

test("architecture cycle gate treats literal dynamic import as a value edge", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-value-cycle-dynamic-", {
    "src/engine/a.ts": 'export async function load() { return import("./b.js"); }\n',
    "src/engine/b.ts": 'import { load } from "./a.js"; export { load };\n',
  });

  assert.equal(scanTypeScriptValueImportCycles({ repositoryRoot: fixtureRoot }).length, 1);
});

test("architecture cycle gate ignores erased TypeScript type edges", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-value-cycle-types-", {
    "src/engine/a.ts": 'import type { B } from "./b.js"; export interface A { readonly b: B }\n',
    "src/engine/b.ts":
      'import { type A } from "./a.js"; export type { A as OtherA } from "./a.js"; export interface B { readonly a: A }\n',
  });

  assert.deepEqual(scanTypeScriptValueImportCycles({ repositoryRoot: fixtureRoot }), []);
});

test("architecture cycle gate finds no unexcepted TypeScript value import cycle in this repository", () => {
  assert.deepEqual(scanTypeScriptValueImportCycles({ repositoryRoot }), []);
});

test("package implementations cannot import their own package index", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-self-index-", {
    "packages/widget/package.json": JSON.stringify({ name: "@pico/widget" }),
    "packages/widget/src/index.ts": 'export * from "./parse.js";\n',
    "packages/widget/src/parse.ts":
      'import { helper } from "@pico/widget"; export const parse = helper;\n',
    "packages/widget/src/type-only.ts":
      'import type { Widget } from "@pico/widget"; export type WidgetAlias = Widget;\n',
  });

  assert.deepEqual(scanPackageIndexSelfImports({ repositoryRoot: fixtureRoot }), [
    {
      rule: "package-index-self-import",
      source: "packages/widget/src/parse.ts",
      target: "@pico/widget",
    },
  ]);
});

test("architecture self-index gate finds no package implementation importing its own index", () => {
  assert.deepEqual(scanPackageIndexSelfImports({ repositoryRoot }), []);
});

test("architecture cycle exceptions cannot outlive their cycle", () => {
  assert.deepEqual(
    scanValueCycleExceptionIntegrity({
      cycleExceptions: [{ taskId: "GOV-03", reason: "fixed", members: ["a.ts", "b.ts"] }],
      matchedExceptions: [],
    }).map(({ rule, source }) => ({ rule, source })),
    [{ rule: "stale-value-cycle-exception", source: "a.ts -> b.ts" }],
  );
});

test("architecture boundary gate resolves source files before matching directories and follows directory barrels", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-directory-boundary-", {
    "packages/storage/src/consumer.ts": 'import { value } from "../contracts"; export { value };\n',
    "packages/storage/contracts.tsx": 'export { value } from "../runtime/src/private.js";\n',
    "packages/storage/contracts/index.ts": "export const value = 0;\n",
    "packages/storage/src/directory.ts":
      'import { value } from "../directory"; export { value };\n',
    "packages/storage/directory/index.ts":
      'export { value } from "../../runtime/src/private.js";\n',
    "packages/runtime/src/private.ts": "export const value = 1;\n",
  });

  assert.deepEqual(
    scanArchitectureBoundaries({ repositoryRoot: fixtureRoot }).map(({ rule, target }) => ({
      rule,
      target,
    })),
    [
      { rule: "storage-to-implementation", target: "packages/storage/contracts.tsx" },
      { rule: "storage-to-implementation", target: "packages/storage/directory/index.ts" },
    ],
  );
});

test("architecture boundary gate rejects Storage type-only imports from Runtime", async (context) => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-architecture-type-edge-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src", "apps", "packages/storage/src", "packages/runtime/src"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "packages/storage/src/consumer.ts"),
    'import type { RuntimePrivateType } from "../../runtime/src/private.js";\n',
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/runtime/src/private.ts"),
    "export interface RuntimePrivateType { readonly value: string }\n",
    "utf8",
  );

  const violations = scanArchitectureBoundaries({ repositoryRoot: fixtureRoot });
  assert.deepEqual(
    violations.map(({ rule, specifier }) => ({ rule, specifier })),
    [
      {
        rule: "storage-to-implementation",
        specifier: "../../runtime/src/private.js",
      },
    ],
  );
});

test("architecture boundary gate rejects Core imports from implementation areas", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-core-boundary-", {
    "packages/core/src/contract.ts":
      'import { runtimeValue } from "../../runtime/src/private.js"; export const contract = runtimeValue;\n',
    "packages/runtime/src/private.ts": "export const runtimeValue = 1;\n",
  });

  assert.deepEqual(
    scanArchitectureBoundaries({ repositoryRoot: fixtureRoot }).map(({ rule, source, target }) => ({
      rule,
      source,
      target,
    })),
    [
      {
        rule: "core-to-implementation",
        source: "packages/core/src/contract.ts",
        target: "packages/runtime/src/private.ts",
      },
    ],
  );
});

test("architecture boundary gate rejects Storage imports from Runtime", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-storage-boundary-", {
    "packages/storage/src/store.ts":
      'import { runtimeValue } from "../../runtime/src/private.js"; export const stored = runtimeValue;\n',
    "packages/runtime/src/private.ts": "export const runtimeValue = 1;\n",
  });

  assert.deepEqual(
    scanArchitectureBoundaries({ repositoryRoot: fixtureRoot }).map(({ rule, source, target }) => ({
      rule,
      source,
      target,
    })),
    [
      {
        rule: "storage-to-implementation",
        source: "packages/storage/src/store.ts",
        target: "packages/runtime/src/private.ts",
      },
    ],
  );
});

test("architecture boundary gate keeps Runtime independent from daemon composition", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-runtime-daemon-boundary-", {
    "packages/runtime/src/consumer.ts":
      'import type { HostContract } from "../../pico-host/src/contracts.js"; export type RuntimeHost = HostContract;\n',
    "packages/pico-host/src/contracts.ts":
      "export interface HostContract { readonly id: string }\n",
  });

  assert.deepEqual(
    scanArchitectureBoundaries({ repositoryRoot: fixtureRoot }).map(({ rule, source, target }) => ({
      rule,
      source,
      target,
    })),
    [
      {
        rule: "runtime-to-daemon",
        source: "packages/runtime/src/consumer.ts",
        target: "packages/pico-host/src/contracts.ts",
      },
    ],
  );
});

test("architecture boundary gate blocks Desktop renderer imports from Main implementation", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-desktop-area-boundary-", {
    "apps/desktop/src/renderer/consumer.ts":
      'import { privileged } from "../main/private.js"; export const value = privileged;\n',
    "apps/desktop/src/main/private.ts": "export const privileged = 1;\n",
  });

  assert.deepEqual(
    scanArchitectureBoundaries({ repositoryRoot: fixtureRoot }).map(({ rule, source, target }) => ({
      rule,
      source,
      target,
    })),
    [
      {
        rule: "desktop-renderer-to-main",
        source: "apps/desktop/src/renderer/consumer.ts",
        target: "apps/desktop/src/main/private.ts",
      },
    ],
  );
});

test("architecture package gate blocks Desktop surfaces from importing @pico/cli", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-desktop-cli-boundary-", {
    "apps/desktop/package.json": JSON.stringify({
      name: "@pico/desktop",
      dependencies: { "@pico/commands": "*" },
    }),
    "apps/desktop/src/renderer/consumer.ts":
      'import type { LocalCommandResult } from "@pico/cli/command-contracts"; export type Result = LocalCommandResult;\n',
  });

  assert.deepEqual(
    scanWorkspacePackageBoundaries({ repositoryRoot: fixtureRoot }).map(
      ({ rule, source, target, specifier }) => ({ rule, source, target, specifier }),
    ),
    [
      {
        rule: "workspace-package-reverse-dependency",
        source: "apps/desktop/src/renderer/consumer.ts",
        target: "@pico/cli/command-contracts",
        specifier: "@pico/cli/command-contracts",
      },
    ],
  );
});

test("architecture gate flags locally-defined cross-cutting primitives", async (context) => {
  // 横切超时原语必须统一用 Runtime deadline 模块，不得本地重定义。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-cross-cutting-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src/runtime", "apps", "packages"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "src/runtime/custom.ts"),
    "async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> { return p; }\n" +
      "function settleWithinDeadline(p: Promise<unknown>, ms: number): Promise<boolean> { return Promise.resolve(true); }\n",
    "utf8",
  );

  const violations = scanCrossCuttingDefinitions({ repositoryRoot: fixtureRoot });
  assert.deepEqual(
    violations
      .map(({ rule, target }) => ({ rule, target }))
      .sort((a, b) => a.target.localeCompare(b.target)),
    [
      { rule: "cross-cutting-duplicate-definition", target: "settleWithinDeadline" },
      { rule: "cross-cutting-duplicate-definition", target: "withTimeout" },
    ],
  );
});

test("architecture gate allows canonical core primitives and flags local copies", async (context) => {
  // GOV-05：isRecord/errorMessage/isNodeCode 只允许在 core 的 canonical 文件定义。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-core-primitive-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src", "apps", "packages/core/src", "packages/storage/src"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "packages/core/src/json.ts"),
    'export function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object"; }\n',
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/core/src/errors.ts"),
    "export function errorMessage(error: unknown): string { return String(error); }\n",
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/storage/src/copy.ts"),
    'function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object"; }\n' +
      "function errorMessage(error: unknown): string { return String(error); }\n",
    "utf8",
  );

  const violations = scanCanonicalPrimitiveRedefinitions({ repositoryRoot: fixtureRoot });
  assert.deepEqual(
    violations.map(({ rule, source, target }) => ({ rule, source, target })),
    [
      {
        rule: "canonical-primitive-redefinition",
        source: "packages/storage/src/copy.ts",
        target: "errorMessage",
      },
      {
        rule: "canonical-primitive-redefinition",
        source: "packages/storage/src/copy.ts",
        target: "isRecord",
      },
    ],
  );
});

test("architecture gate flags dynamic import() of Runtime from Storage", async (context) => {
  // 动态 import() 与静态 import 同权：storage 不得在运行时加载 runtime 实现。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-architecture-dynamic-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src", "apps", "packages/storage/src", "packages/runtime/src"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "packages/runtime/src/private.ts"),
    "export const secret = 42;\n",
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/storage/src/consumer.ts"),
    'async function go() { await import("../../runtime/src/private.js"); }\n',
    "utf8",
  );

  const violations = scanArchitectureBoundaries({ repositoryRoot: fixtureRoot });
  assert.deepEqual(
    violations.map(({ rule, specifier }) => ({ rule, specifier })),
    [
      {
        rule: "storage-to-implementation",
        specifier: "../../runtime/src/private.js",
      },
    ],
  );
});

test("architecture gate sees through neutral-zone re-export bridges", async (context) => {
  // packages/storage/util/bridge.ts re-export runtime 内容后，storage import bridge
  // 等价于直连 runtime。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-architecture-bridge-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src", "apps", "packages/storage/src", "packages/storage/util", "packages/runtime/src"].map(
      (path) => mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "packages/runtime/src/private.ts"),
    "export const secret = 42;\n",
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/storage/util/bridge.ts"),
    'export * from "../../runtime/src/private.js";\n',
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/storage/src/consumer.ts"),
    'import { secret } from "../util/bridge.js";\n',
    "utf8",
  );

  const violations = scanArchitectureBoundaries({ repositoryRoot: fixtureRoot });
  assert.deepEqual(
    violations.map(({ rule, specifier }) => ({ rule, specifier })),
    [
      {
        rule: "storage-to-implementation",
        specifier: "../util/bridge.js",
      },
    ],
  );
});

test("architecture gate does not mistake string literals for imports", async (context) => {
  // `export const notes = "../../runtime/private.js"` 是字符串字面量，不是 import。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-architecture-literal-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src", "apps", "packages/storage/src", "packages/runtime/src"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "packages/runtime/src/private.ts"),
    "export const secret = 42;\n",
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/storage/src/consumer.ts"),
    'export const notes = "../../runtime/src/private.js";\n',
    "utf8",
  );

  const violations = scanArchitectureBoundaries({ repositoryRoot: fixtureRoot });
  assert.deepEqual(violations, []);
});

test("architecture gate flags handwritten new Promise + setTimeout primitives", async (context) => {
  // 语义化横切原语规则：同文件 new Promise + setTimeout 共现 = 手写超时原语。
  // canonical 文件（packages/core/src/async.ts）白名单豁免；生成物跳过。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-timeout-primitive-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src/util", "apps", "packages/core/src"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  const primitive = "const p = new Promise((r) => setTimeout(r, 100));\n";
  await writeFile(join(fixtureRoot, "src/util/custom.ts"), primitive, "utf8");
  await writeFile(join(fixtureRoot, "packages/core/src/async.ts"), primitive, "utf8");
  await writeFile(join(fixtureRoot, "src/util/bundle.generated.ts"), primitive, "utf8");

  const violations = scanHandwrittenTimeoutPrimitives({
    repositoryRoot: fixtureRoot,
    whitelist: new Map([["packages/core/src/async.ts", "canonical"]]),
  });
  assert.deepEqual(violations, [
    {
      rule: "handwritten-timeout-primitive",
      source: "src/util/custom.ts",
      target: "new Promise + setTimeout",
    },
  ]);
});

test("architecture gate fails when a timeout whitelist entry no longer exists", async (context) => {
  // 白名单不可腐化：路径消失即 stale 违规，新增违规无法借历史路径豁免。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-timeout-whitelist-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src/util", "apps", "packages"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "src/util/primitive.ts"),
    "const p = new Promise((r) => setTimeout(r, 100));\n",
    "utf8",
  );

  const violations = scanHandwrittenTimeoutPrimitives({
    repositoryRoot: fixtureRoot,
    whitelist: new Map([
      ["src/util/primitive.ts", "既有原语"],
      ["src/gone.ts", "已删除文件"],
    ]),
  });
  assert.deepEqual(violations, [
    { rule: "stale-timeout-whitelist-entry", source: "src/gone.ts", target: "已删除文件" },
  ]);
});

test("architecture gate flags canonical primitive redefinition outside the canonical file", async (context) => {
  // canonical 原语名 raceWithDeadline 只能在 core async 模块定义；
  // import 是引用不是定义，不算违规。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-canonical-redefinition-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src/util", "apps", "packages/core/src"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "src/util/custom.ts"),
    "function raceWithDeadline(p: Promise<unknown>, ms: number) { return p; }\n",
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "src/util/consumer.ts"),
    'import { raceWithDeadline } from "../util/race-with-deadline.js";\n',
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/core/src/async.ts"),
    "export async function raceWithDeadline(p: Promise<unknown>, ms: number): Promise<boolean> { return true; }\n",
    "utf8",
  );

  const violations = scanCanonicalPrimitiveRedefinitions({ repositoryRoot: fixtureRoot });
  assert.deepEqual(violations, [
    {
      rule: "canonical-primitive-redefinition",
      source: "src/util/custom.ts",
      target: "raceWithDeadline",
    },
  ]);
});

test("architecture gate flags formatBytes/stableStringify redefinitions outside core", async (context) => {
  // GOV-06：格式化/稳定序列化原语只在 @pico/core 定义；其他位置的同名定义即违规。
  const fixtureRoot = await mkdtemp(join(tmpdir(), "pico-core-canonical-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src/util", "apps", "packages/core/src"].map((path) =>
      mkdir(join(fixtureRoot, path), { recursive: true }),
    ),
  );
  await writeFile(
    join(fixtureRoot, "src/util/format.ts"),
    "function formatBytes(bytes: number): string { return String(bytes); }\n" +
      "function stableStringify(value: unknown): string { return JSON.stringify(value); }\n",
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/core/src/text.ts"),
    "export function formatBytes(bytes: number): string { return String(bytes); }\n",
    "utf8",
  );
  await writeFile(
    join(fixtureRoot, "packages/core/src/json.ts"),
    "export function stableStringify(value: unknown): string { return JSON.stringify(value); }\n",
    "utf8",
  );

  const violations = scanCanonicalPrimitiveRedefinitions({ repositoryRoot: fixtureRoot });
  assert.deepEqual(violations, [
    {
      rule: "canonical-primitive-redefinition",
      source: "src/util/format.ts",
      target: "formatBytes",
    },
    {
      rule: "canonical-primitive-redefinition",
      source: "src/util/format.ts",
      target: "stableStringify",
    },
  ]);
});

test("architecture gate rejects app reverse dependencies", async (context) => {
  // apps 加入层表：mobile 只能依赖 protocol/remote-client/transcript-replica。
  const fixtureRoot = await createArchitectureFixture(context, "pico-app-boundary-", {
    "apps/mobile/package.json": JSON.stringify({
      name: "@pico/mobile",
      dependencies: { "@pico/protocol": "*" },
    }),
    "apps/mobile/src/consumer.ts":
      'import { ask } from "@pico/pico-host/ask-user-tool"; export const value = ask;\n',
  });

  assert.deepEqual(
    scanWorkspacePackageBoundaries({ repositoryRoot: fixtureRoot }).map(
      ({ rule, source, target }) => ({ rule, source, target }),
    ),
    [
      {
        rule: "workspace-package-reverse-dependency",
        source: "apps/mobile/src/consumer.ts",
        target: "@pico/pico-host/ask-user-tool",
      },
    ],
  );
});

test("architecture gate accepts declared app edges and reports undeclared ones", async (context) => {
  const fixtureRoot = await createArchitectureFixture(context, "pico-app-declared-", {
    "apps/mobile/package.json": JSON.stringify({
      name: "@pico/mobile",
      dependencies: { "@pico/protocol": "*", "@pico/remote-client": "*" },
    }),
    "apps/mobile/src/consumer.ts": [
      'import { frame } from "@pico/protocol/runtime";',
      'import { client } from "@pico/remote-client";',
      'import { replica } from "@pico/transcript-replica";',
      "export const value = [frame, client, replica];",
    ].join("\n"),
    "packages/protocol/package.json": JSON.stringify({
      name: "@pico/protocol",
      exports: { "./runtime": { import: "./dist/runtime.js" } },
    }),
    "packages/protocol/src/runtime.ts": "export const frame = 1;\n",
    "packages/remote-client/package.json": JSON.stringify({
      name: "@pico/remote-client",
      exports: { ".": { import: "./dist/index.js" } },
    }),
    "packages/remote-client/src/index.ts": "export const client = 1;\n",
    "packages/transcript-replica/package.json": JSON.stringify({
      name: "@pico/transcript-replica",
      exports: { ".": { import: "./dist/index.js" } },
    }),
    "packages/transcript-replica/src/index.ts": "export const replica = 1;\n",
  });

  assert.deepEqual(
    scanWorkspacePackageBoundaries({ repositoryRoot: fixtureRoot }).map(({ rule, target }) => ({
      rule,
      target,
    })),
    [{ rule: "workspace-package-undeclared-dependency", target: "@pico/transcript-replica" }],
  );
});

test("architecture gate rejects stale and unresolvable boundary exceptions", async (context) => {
  // 例外只能随 owner 任务删除：未再被导入（stale）或说明符已不存在都失败。
  const fixtureRoot = await createArchitectureFixture(context, "pico-boundary-exceptions-", {
    "packages/pico-host/package.json": JSON.stringify({
      name: "@pico/pico-host",
      exports: { "./ask-user-tool": { import: "./dist/ask-user-tool.js" } },
    }),
    "packages/pico-host/src/ask-user-tool.ts": "export const ask = 1;\n",
  });
  const exceptions = [
    {
      taskId: "GOV-17",
      from: "cli",
      to: "pico-host",
      reason: "fixture",
      specifiers: ["@pico/pico-host/ask-user-tool", "@pico/pico-host/gone"],
    },
  ] as const;

  assert.deepEqual(
    scanBoundaryExceptionIntegrity({
      repositoryRoot: fixtureRoot,
      boundaryExceptions: exceptions,
      matchedExceptions: [],
    }).map(({ rule, target }) => ({ rule, target })),
    [
      { rule: "stale-boundary-exception", target: "@pico/pico-host/ask-user-tool" },
      { rule: "stale-boundary-exception", target: "@pico/pico-host/gone" },
      { rule: "unresolvable-boundary-exception", target: "@pico/pico-host/gone" },
    ],
  );
  assert.deepEqual(
    scanBoundaryExceptionIntegrity({
      repositoryRoot: fixtureRoot,
      boundaryExceptions: exceptions,
      matchedExceptions: [
        {
          ...exceptions[0],
          source: "packages/cli/src/index.ts",
          specifier: "@pico/pico-host/ask-user-tool",
        },
      ],
    }).map(({ rule, target }) => ({ rule, target })),
    [
      { rule: "stale-boundary-exception", target: "@pico/pico-host/gone" },
      { rule: "unresolvable-boundary-exception", target: "@pico/pico-host/gone" },
    ],
  );
});

test("architecture gate rejects CLI host services, value imports of type-only contracts, re-exports and dynamic imports", async (context) => {
  // 旧实现：CLI 可直接值导入 host 服务/类型模块，门禁只拦引擎装配。
  // 新实现（ADR-0016）：分类 allowlist + `import type` 约束；下列均必须失败。
  const fixtureRoot = await createArchitectureFixture(context, "pico-cli-host-imports-", {
    "packages/cli/package.json": JSON.stringify({
      name: "@pico/cli",
      dependencies: { "@pico/pico-host": "*" },
    }),
    "packages/cli/src/bad.ts": [
      'import { globalApprovalManager } from "@pico/pico-host/global-approval-manager";',
      'import { SessionRuntime } from "@pico/pico-host/session-runtime";',
      'import "@pico/pico-host/worker";',
      'export * from "@pico/pico-host/ask-user-tool";',
      'export const lazy = () => import("@pico/pico-host/session-runtime");',
    ].join("\n"),
  });

  const violations = scanCliHostImports({ repositoryRoot: fixtureRoot });
  assert.deepEqual(
    violations
      .filter(({ rule }) => rule !== "stale-cli-host-allowlist-entry")
      .map(({ rule, target }) => ({ rule, target })),
    [
      { rule: "cli-host-reexport", target: "@pico/pico-host/ask-user-tool" },
      { rule: "cli-host-type-import-required", target: "@pico/pico-host/global-approval-manager" },
      { rule: "cli-host-import-not-allowlisted", target: "@pico/pico-host/session-runtime" },
      { rule: "cli-host-dynamic-import", target: "@pico/pico-host/session-runtime" },
      { rule: "cli-host-import-not-allowlisted", target: "@pico/pico-host/worker" },
    ],
  );
  assert.equal(
    violations.filter(({ rule }) => rule === "stale-cli-host-allowlist-entry").length,
    CLI_HOST_IMPORT_ALLOWLIST.size,
    "未导入的 allowlist 条目必须暴露为 stale，防止例外腐化",
  );
});

async function createArchitectureFixture(
  context: TestContext,
  prefix: string,
  files: Readonly<Record<string, string>>,
) {
  const fixtureRoot = await mkdtemp(join(tmpdir(), prefix));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  await Promise.all(
    ["src", "apps", "packages"].map((path) => mkdir(join(fixtureRoot, path), { recursive: true })),
  );
  for (const [path, source] of Object.entries(files)) {
    const target = join(fixtureRoot, path);
    await mkdir(resolve(target, ".."), { recursive: true });
    await writeFile(target, source, "utf8");
  }
  return fixtureRoot;
}
