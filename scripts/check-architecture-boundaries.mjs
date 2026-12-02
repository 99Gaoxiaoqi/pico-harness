import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, relative, resolve, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_ROOTS = ["src", "apps", "packages"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const IMPORT_DECLARATION =
  /(?:^|[;\n])\s*(import|export)\s+(type\s+)?([\s\S]*?)(\s+from\s+)?["']([^"']+)["']\s*;?/g;
// Dynamic import() is a runtime load and must be visible to the gate:
// `await import("../runtime/private.js")` previously slipped through entirely.
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

/**
 * 手写超时原语白名单（2026-11-30 GOV-01 逐条核验后重建）。
 *
 * 语义：同文件同时出现 `new Promise` 构造与 `setTimeout` 调用，即手写
 * "Promise + 定时器"原语（race-with-deadline 的雏形），应统一收敛到
 * `@pico/core/async`（Node 专属 unref 定时器在 `@pico/runtime-host/deadline`）。规则只拦截新增文件/新增共现，既有平台、
 * 传输与移动端定时器显式豁免（收敛迁移候选）。
 *
 * 白名单是不可腐化的：扫描启动时逐条 `existsSync`，缺失即
 * `stale-timeout-whitelist-entry` 违规。因此条目只能随代码迁移一起删除，
 * 不能停留在已不存在的 `src/*` 旧路径上（GOV-01 已删除 22 条死条目）。
 */
const HANDWRITTEN_TIMEOUT_WHITELIST = new Map([
  // runtime-host 骨架移植（阶段 3-A）：连接机制层的退避/握手超时/idle drain，
  // 移植自 runtime-host 模式，非业务超时原语，不收敛到 core async。
  ["packages/runtime-host/src/client/connection.ts", "骨架：握手/连接/request 超时"],
  ["packages/runtime-host/src/control/artifact-writer-bootstrap-lock.ts", "骨架：flock 自旋 sleep"],
  ["packages/runtime-host/src/server/host-kernel.ts", "骨架：idle drain / shutdown grace 定时器"],
  [
    "packages/runtime-host/src/server/connection-session.ts",
    "骨架：operation server-side deadline（挂死 handler 防泄漏）",
  ],
  ["packages/runtime-host/src/transport/framed-transport.ts", "骨架：帧读超时"],
  ["apps/mobile/src/pairing.ts", "移动端配对轮询；沿用移动端独立定时器，不依赖 Node Runtime"],
  [
    "packages/remote-client/src/relay-transport.ts",
    "移动端纯传输：Relay WSS握手/请求超时与事件回调共存，不依赖 Node Runtime",
  ],
  ["packages/remote-relay/src/server.ts", "独立Relay传输：首帧期限和关闭宽限；不依赖业务Runtime"],
  [
    "packages/remote-relay/src/control.ts",
    "独立Relay私有控制通道：连接/读取期限；不依赖业务Runtime",
  ],
  ["apps/mobile/src/store.tsx", "移动端短时配对轮询，不依赖 Node Runtime"],
  ["apps/mobile/src/transcript.ts", "移动端历史恢复的总等待预算；不可依赖 Node Runtime deadline"],
  [
    "packages/remote-client/src/index.ts",
    "移动端纯传输：WSS 握手与订阅超时；不可依赖 Node Runtime",
  ],
]);

/**
 * 已知边界例外：每条必须带 owner 任务 ID 与收敛计划；任务完成后删除条目。
 * `specifiers` 是精确说明符，不允许包级通配：例外扩大即门禁失败。
 * 例外必须仍被真实导入（GOV-01 的 integrity 扫描），否则视为腐化。
 * GOV-17 已决策（ADR-0016 方案 A：CLI 保持瘦客户端），例外清零；CLI 仅保留
 * 下方分类 allowlist 中的连接入口与只读类型契约。
 */
const KNOWN_BOUNDARY_EXCEPTIONS = [];

/**
 * CLI → pico-host 分类 allowlist（ADR-0016 方案 A）。
 *
 * 精确说明符，无通配：新增导入必须显式登记并说明类别，扩大即失败。
 * 类别语义：
 *  - "connection"：唯一本机连接入口（LocalRuntimeClient）；
 *  - "types"：仅允许 `import type`（D14 校验值/类型）；
 *  - "pure"：无状态纯函数（当前无条目）；
 * 服务类（service）不允许：必须改走 RPC 或迁入客户端包。
 */
export const CLI_HOST_IMPORT_ALLOWLIST = new Map([
  ["@pico/pico-host/local-runtime-client", "connection"],
  // 审批/交互 wire 契约的只读类型投影（daemon 是唯一事实源）。
  ["@pico/pico-host/ask-user-tool", "types"],
  ["@pico/pico-host/file-history", "types"],
  ["@pico/pico-host/file-history-runtime", "types"],
  ["@pico/pico-host/global-approval-manager", "types"],
]);

export const CLI_HOST_IMPORT_CATEGORIES = Object.freeze(["connection", "pure", "types"]);

/**
 * 已知值循环例外。GOV-03 闭环后已清零；`members` 必须与当前 SCC 完全一致：
 * 循环修好后条目即 stale，新增例外必须随 owner 任务删除。
 */
const KNOWN_VALUE_CYCLE_EXCEPTIONS = [];

function normalizeRelativePath(path, repositoryRoot = REPOSITORY_ROOT) {
  return relative(repositoryRoot, path).split(sep).join("/");
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

function listSourceFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(path));
    } else if (SOURCE_EXTENSIONS.has(extname(entry.name))) {
      files.push(path);
    }
  }
  return files;
}

function resolveImportPath(importer, specifier) {
  if (!specifier.startsWith(".")) return undefined;
  const requested = resolve(dirname(importer), specifier);
  const candidates = [requested];
  if (extname(requested) === ".js" || extname(requested) === ".jsx") {
    candidates.unshift(
      requested.replace(/\.(?:js|jsx)$/, ".ts"),
      requested.replace(/\.(?:js|jsx)$/, ".tsx"),
    );
  } else if (!extname(requested)) {
    candidates.push(`${requested}.ts`, `${requested}.tsx`);
  }
  candidates.push(resolve(requested, "index.ts"), resolve(requested, "index.tsx"));
  return candidates.find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile());
}

const WORKSPACE_MANIFEST_CACHE = new Map();

function workspaceManifest(packageName, repositoryRoot) {
  let cache = WORKSPACE_MANIFEST_CACHE.get(repositoryRoot);
  if (!cache) {
    cache = new Map();
    WORKSPACE_MANIFEST_CACHE.set(repositoryRoot, cache);
  }
  if (cache.has(packageName)) return cache.get(packageName);
  const directoryName = packageName.replace(/^@pico\//, "");
  let entry;
  for (const group of ["packages", "apps"]) {
    const directory = resolve(repositoryRoot, group, directoryName);
    const manifestPath = resolve(directory, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (manifest.name !== packageName) continue;
    entry = { directory, exports: manifest.exports ?? {} };
    break;
  }
  cache.set(packageName, entry);
  return entry;
}

function matchExportKey(exportsField, requestKey) {
  if (Object.prototype.hasOwnProperty.call(exportsField, requestKey)) return requestKey;
  for (const key of Object.keys(exportsField)) {
    const star = key.indexOf("*");
    if (star === -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      requestKey.length >= prefix.length + suffix.length &&
      requestKey.startsWith(prefix) &&
      requestKey.endsWith(suffix)
    ) {
      return key;
    }
  }
  return undefined;
}

/**
 * Resolve a workspace specifier (`@pico/<pkg>` or `@pico/<pkg>/<subpath>`) to the
 * source file behind its package.json `exports` `import` target (`dist/x.js` ->
 * `src/x.ts`). Wildcard subpath exports are supported. Returns undefined when the
 * package, export key or source file does not exist. Self-references resolve too:
 * that is what makes package-index cycles visible to the SCC scan.
 */
export function resolveWorkspaceSpecifier(specifier, { repositoryRoot = REPOSITORY_ROOT } = {}) {
  if (!specifier.startsWith("@pico/")) return undefined;
  const match = /^(@pico\/[^/]+)(\/.*)?$/.exec(specifier);
  if (!match) return undefined;
  const manifest = workspaceManifest(match[1], repositoryRoot);
  if (!manifest) return undefined;
  const requestKey = match[2] ? `.${match[2]}` : ".";
  const exportKey = matchExportKey(manifest.exports, requestKey);
  if (!exportKey) return undefined;
  const entry = manifest.exports[exportKey];
  const target = typeof entry === "string" ? entry : (entry?.import ?? entry?.default);
  if (typeof target !== "string") return undefined;
  let mappedTarget = target;
  const star = exportKey.indexOf("*");
  if (star !== -1) {
    const suffixLength = exportKey.length - star - 1;
    const wildcard = requestKey.slice(star, requestKey.length - suffixLength);
    mappedTarget = target.replace("*", wildcard);
  }
  const sourcePath = resolve(
    manifest.directory,
    mappedTarget.replace(/^\.\//, "").replace(/^dist\//, "src/"),
  );
  const candidates = [
    sourcePath.replace(/\.js$/, ".ts"),
    sourcePath.replace(/\.js$/, ".tsx"),
    sourcePath,
  ];
  return candidates.find((candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile());
}

function sourceArea(path, repositoryRoot) {
  const normalized = normalizeRelativePath(path, repositoryRoot);
  if (normalized.startsWith("packages/core/src/")) return "core";
  if (normalized.startsWith("packages/storage/src/")) return "storage";
  if (normalized.startsWith("packages/runtime/src/")) return "runtime";
  if (
    normalized.startsWith("packages/pico-host/src/config/") ||
    normalized.startsWith("packages/pico-host/src/documents/") ||
    normalized.startsWith("packages/pico-host/src/prompt/")
  ) {
    return "input";
  }
  if (normalized.startsWith("packages/pico-host/src/provider/")) return "provider";
  if (normalized.startsWith("packages/pico-host/src/")) return "daemon";
  if (normalized.startsWith("apps/desktop/src/renderer/")) return "desktop-renderer";
  if (
    normalized.startsWith("apps/desktop/src/preload/") ||
    normalized.startsWith("apps/desktop/src/shared/")
  ) {
    return "desktop-preload";
  }
  if (
    normalized.startsWith("apps/desktop/src/main/") ||
    normalized.startsWith("apps/desktop/src/platform/")
  ) {
    return "desktop-main";
  }
  if (normalized.startsWith("apps/mobile/src/")) return "mobile";
  return undefined;
}

function isDaemonBarrel(path, repositoryRoot) {
  return normalizeRelativePath(path, repositoryRoot) === "packages/pico-host/src/index.ts";
}

function isPureTypeImport(declaration) {
  return declaration.typeOnly;
}

function classifyViolation(importer, target, declaration, repositoryRoot, fromArea, toArea) {
  // fromArea/toArea override the raw areas for neutral files whose effective area is
  // derived from their re-exports (see effectiveSourceArea).
  const from = fromArea ?? sourceArea(importer, repositoryRoot);
  const to = toArea ?? sourceArea(target, repositoryRoot);
  if (!from || !to) return undefined;

  // Core owns pure contracts only. It must not reach into any implementation area;
  // those areas may depend on Core, never the reverse.
  if (from === "core" && to !== "core") return "core-to-implementation";
  // Storage may use Core contracts but cannot absorb Runtime, Host or entrypoint logic.
  if (from === "storage" && to !== "storage" && to !== "core") {
    return "storage-to-implementation";
  }

  if (from === "input" && to === "daemon" && isDaemonBarrel(target, repositoryRoot)) {
    return "input-to-daemon-barrel";
  }
  // Runtime application contracts must not reach daemon composition details, even by
  // relative source escape; daemon remains the outer composition root.
  if (from === "runtime" && to === "daemon") return "runtime-to-daemon";
  // Desktop renderer may consume preload contracts but never Main implementation.
  if (from === "desktop-renderer" && to === "desktop-main") return "desktop-renderer-to-main";
  // Preload is the narrow bridge contract; it must not reach either side's implementation.
  if (from === "desktop-preload" && (to === "desktop-main" || to === "desktop-renderer")) {
    return "desktop-preload-to-implementation";
  }
  // Other pure type imports express contract dependencies without loading implementations.
  if (isPureTypeImport(declaration)) return undefined;
  if (from === "provider" && to === "input") return "provider-to-input-concrete";
  return undefined;
}

function parseImportsFromSource(source) {
  const imports = [];
  for (const match of source.matchAll(IMPORT_DECLARATION)) {
    const [, kind, typeModifier, clause, fromPart, specifier] = match;
    if (!specifier || !kind) continue;
    // A non-empty clause without a `from` keyword is not a valid import/export-from
    // declaration: `export const notes = "../runtime/private.js"` is a string literal,
    // not an import. Bare `import "module"` (side-effect import, empty clause) and
    // `export * from "..."` (has `from`) stay valid.
    if (clause.trim() && !fromPart) continue;
    imports.push({
      specifier,
      typeOnly: typeModifier?.trim() === "type",
      clause: clause ?? "",
    });
  }
  // Dynamic import() is always a runtime load: never type-only, never an export.
  for (const match of source.matchAll(DYNAMIC_IMPORT)) {
    imports.push({ specifier: match[1], typeOnly: false, clause: "", dynamic: true });
  }
  return imports;
}

/**
 * Re-export statements on a file (`export * from`, `export { x } from`,
 * `export type * from`, `export type { x } from`). A neutral file that re-exports
 * protected content is a pass-through of that area, not a neutral wall.
 */
function parseReExports(source) {
  const specifiers = [];
  for (const match of source.matchAll(/export[\s\S]*?from\s+["']([^"']+)["']/g)) {
    specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Effective source area of a file: its declared area, or — for files in the neutral
 * zone (sourceArea === undefined) — the area of the first protected file they
 * re-export from. Neutral chains are followed recursively; re-export cycles between
 * neutral files resolve to neutral. Conservative: when several areas are re-exported,
 * the first protected hit wins (over-reporting is preferred over blind spots).
 */
function effectiveSourceArea(path, repositoryRoot, cache, source, visiting = new Set()) {
  if (cache.has(path)) return cache.get(path);
  if (visiting.has(path)) return undefined;
  visiting.add(path);
  let area = sourceArea(path, repositoryRoot);
  if (!area) {
    const text = source ?? stripComments(readFileSync(path, "utf8"));
    for (const specifier of parseReExports(text)) {
      const target = resolveImportPath(path, specifier);
      if (!target) continue;
      area = effectiveSourceArea(target, repositoryRoot, cache, undefined, visiting);
      if (area) break;
    }
  }
  visiting.delete(path);
  cache.set(path, area);
  return area;
}

/**
 * Scan source imports for current architecture violations. This function is exported so
 * integration tests can exercise the gate without duplicating its import-resolution logic.
 */
export function scanArchitectureBoundaries({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const sourceFiles = SOURCE_ROOTS.flatMap((root) =>
    listSourceFiles(resolve(repositoryRoot, root)),
  );
  const areaCache = new Map();
  const violations = [];
  for (const importer of sourceFiles) {
    const source = stripComments(readFileSync(importer, "utf8"));
    const fromArea = effectiveSourceArea(importer, repositoryRoot, areaCache, source);
    for (const declaration of parseImportsFromSource(source)) {
      const target = resolveImportPath(importer, declaration.specifier);
      if (!target) continue;
      const toArea = effectiveSourceArea(target, repositoryRoot, areaCache);
      const rule = classifyViolation(
        importer,
        target,
        declaration,
        repositoryRoot,
        fromArea,
        toArea,
      );
      if (!rule) continue;
      violations.push({
        rule,
        source: normalizeRelativePath(importer, repositoryRoot),
        target: normalizeRelativePath(target, repositoryRoot),
        specifier: declaration.specifier,
      });
    }
  }
  return violations.sort((left, right) =>
    `${left.rule}|${left.source}|${left.target}`.localeCompare(
      `${right.rule}|${right.source}|${right.target}`,
    ),
  );
}

const PACKAGE_DEPENDENCY_LAYERS = {
  core: [],
  storage: ["core"],
  runtime: ["core", "storage"],
  // Wire validation reuses pure Core Goal contracts; no Runtime/Storage dependency.
  protocol: ["core"],
  "transcript-replica": ["core", "protocol"],
  "remote-client": ["core", "protocol"],
  "remote-gateway": ["core", "storage", "protocol", "runtime", "runtime-host", "pico-host"],
  "remote-relay": ["core"],
  "runtime-host": ["core", "runtime"],
  "pico-host": ["core", "storage", "runtime", "protocol", "runtime-host", "transcript-replica"],
  // Slash Command contracts and UI-free implementations shared by CLI and Desktop.
  commands: ["core", "protocol", "runtime", "pico-host"],
  // CLI → pico-host: only classified, precise specifiers (ADR-0016 方案 A).
  // Services are absent by construction; value/type semantics are enforced by D14.
  cli: [
    "core",
    "storage",
    "runtime",
    "protocol",
    "runtime-host",
    "transcript-replica",
    "remote-gateway",
    "commands",
  ],
};

/**
 * Apps are split by runtime surface, not by Electron package: Renderer only sees wire
 * contracts, Preload/shared are the narrow bridge contract, Main is the privileged
 * composition client, and Mobile is a remote-only client.
 */
const APP_DEPENDENCY_LAYERS = {
  "desktop-renderer": {
    manifest: "apps/desktop/package.json",
    sourceRoots: ["apps/desktop/src/renderer"],
    allowed: ["core", "protocol", "transcript-replica", "commands"],
  },
  "desktop-preload": {
    manifest: "apps/desktop/package.json",
    sourceRoots: ["apps/desktop/src/preload", "apps/desktop/src/shared"],
    allowed: ["core", "protocol", "commands"],
  },
  "desktop-main": {
    manifest: "apps/desktop/package.json",
    sourceRoots: ["apps/desktop/src/main", "apps/desktop/src/platform"],
    allowed: [
      "core",
      "protocol",
      "runtime",
      "runtime-host",
      "storage",
      "pico-host",
      "remote-gateway",
      "commands",
    ],
  },
  mobile: {
    manifest: "apps/mobile/package.json",
    sourceRoots: ["apps/mobile/src"],
    allowed: ["protocol", "remote-client", "transcript-replica"],
  },
};

/** Check actual workspace specifiers, including erased types and dynamic imports. */
export function scanWorkspacePackageBoundaries({
  repositoryRoot = REPOSITORY_ROOT,
  boundaryExceptions = KNOWN_BOUNDARY_EXCEPTIONS,
  matchedExceptions,
} = {}) {
  const violations = [];
  const layers = [
    ...Object.entries(PACKAGE_DEPENDENCY_LAYERS).map(([name, allowed]) => ({
      area: name,
      allowed,
      manifest: `packages/${name}/package.json`,
      packageDirectory: resolve(repositoryRoot, "packages", name),
      sourceRoots: [resolve(repositoryRoot, "packages", name, "src")],
    })),
    ...Object.entries(APP_DEPENDENCY_LAYERS).map(([area, definition]) => {
      const manifestPath = resolve(repositoryRoot, definition.manifest);
      return {
        area,
        allowed: definition.allowed,
        manifest: definition.manifest,
        packageDirectory: resolve(manifestPath, ".."),
        sourceRoots: definition.sourceRoots.map((root) => resolve(repositoryRoot, root)),
      };
    }),
  ];
  for (const layer of layers) {
    const existingRoots = layer.sourceRoots.filter((root) => existsSync(root));
    if (existingRoots.length === 0) continue;
    const manifestPath = resolve(repositoryRoot, layer.manifest);
    const manifest = existsSync(manifestPath)
      ? JSON.parse(readFileSync(manifestPath, "utf8"))
      : undefined;
    for (const sourceRoot of existingRoots) {
      for (const file of listSourceFiles(sourceRoot)) {
        const source = normalizeRelativePath(file, repositoryRoot);
        const ast = ts.createSourceFile(
          file,
          readFileSync(file, "utf8"),
          ts.ScriptTarget.Latest,
          true,
        );
        const imports = new Set();
        const visit = (node) => {
          if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
          ) {
            imports.add(node.moduleSpecifier.text);
          } else if (
            ts.isImportTypeNode(node) &&
            ts.isLiteralTypeNode(node.argument) &&
            ts.isStringLiteral(node.argument.literal)
          ) {
            imports.add(node.argument.literal.text);
          } else if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(node.expression) && node.expression.text === "require")) &&
            node.arguments[0] &&
            ts.isStringLiteral(node.arguments[0])
          ) {
            imports.add(node.arguments[0].text);
          }
          ts.forEachChild(node, visit);
        };
        visit(ast);
        for (const specifier of imports) {
          let rule;
          const targetName = specifier.match(/^@pico\/([^/]+)/)?.[1];
          if (targetName && targetName !== layer.area) {
            if (!layer.allowed.includes(targetName)) {
              // CLI → pico-host classified allowlist (ADR-0016); D14 enforces value/type.
              const allowlisted = layer.area === "cli" && CLI_HOST_IMPORT_ALLOWLIST.has(specifier);
              if (!allowlisted) {
                const exception = boundaryExceptions.find(
                  (entry) =>
                    entry.from === layer.area &&
                    entry.to === targetName &&
                    entry.specifiers.includes(specifier),
                );
                if (exception) {
                  matchedExceptions?.push({ ...exception, source, specifier });
                } else {
                  rule = "workspace-package-reverse-dependency";
                }
              }
            } else if (manifest && !manifest.dependencies?.["@pico/" + targetName]) {
              rule = "workspace-package-undeclared-dependency";
            }
          } else if (specifier.startsWith(".")) {
            const requested = resolve(dirname(file), specifier);
            const packageRelative = relative(layer.packageDirectory, requested);
            if (packageRelative === ".." || packageRelative.startsWith(".." + sep)) {
              rule = "workspace-package-source-escape";
            }
          }
          if (rule) violations.push({ rule, source, target: specifier, specifier });
        }
      }
    }
  }
  return violations.sort((left, right) =>
    (left.source + left.target).localeCompare(right.source + right.target),
  );
}

/**
 * CLI→pico-host classified allowlist scanner (ADR-0016 方案 A).
 *
 * Enforces at import-statement granularity: precise specifier, category semantics
 * (`types` must be `import type`), no re-export, no dynamic import, no dead entry.
 * Returned as violations so the same rule runs in CI and in D14 fixtures.
 */
export function scanCliHostImports({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const cliSourceRoot = resolve(repositoryRoot, "packages", "cli", "src");
  if (!existsSync(cliSourceRoot)) return [];
  const violations = [];
  const seenSpecifiers = new Set();
  for (const file of listSourceFiles(cliSourceRoot)) {
    const source = normalizeRelativePath(file, repositoryRoot);
    const text = readFileSync(file, "utf8");
    const push = (rule, specifier) =>
      violations.push({ rule, source, target: specifier, specifier });
    for (const match of text.matchAll(
      /(?:^|\n)\s*(import|export)\s+(type\s+)?[^;]*?from\s+"(@pico\/pico-host[^"]*)"/g,
    )) {
      const kind = match[1];
      const typeOnly = Boolean(match[2]);
      const specifier = match[3] ?? "";
      const category = CLI_HOST_IMPORT_ALLOWLIST.get(specifier);
      if (!category) {
        push("cli-host-import-not-allowlisted", specifier);
        continue;
      }
      if (kind === "export") {
        push("cli-host-reexport", specifier);
        continue;
      }
      if (category === "types" && !typeOnly) {
        push("cli-host-type-import-required", specifier);
        continue;
      }
      seenSpecifiers.add(specifier);
    }
    for (const match of text.matchAll(/(?:^|\n)\s*import\s+"(@pico\/pico-host[^"]*)"/g)) {
      const specifier = match[1] ?? "";
      if (!CLI_HOST_IMPORT_ALLOWLIST.has(specifier)) {
        push("cli-host-import-not-allowlisted", specifier);
      }
    }
    for (const match of text.matchAll(/import\s*\(\s*"(@pico\/pico-host[^"]*)"/g)) {
      push("cli-host-dynamic-import", match[1] ?? "");
    }
  }
  for (const specifier of CLI_HOST_IMPORT_ALLOWLIST.keys()) {
    if (!seenSpecifiers.has(specifier)) {
      violations.push({
        rule: "stale-cli-host-allowlist-entry",
        source: "packages/cli/src",
        target: specifier,
        specifier,
      });
    }
  }
  return violations.sort((left, right) =>
    (left.source + left.target).localeCompare(right.source + right.target),
  );
}

/**
 * Known boundary exceptions may not rot: every listed specifier must still resolve to
 * a source file and must still be imported. Entries disappear only with their owner
 * task, never silently.
 */
export function scanBoundaryExceptionIntegrity({
  repositoryRoot = REPOSITORY_ROOT,
  boundaryExceptions = KNOWN_BOUNDARY_EXCEPTIONS,
  matchedExceptions = [],
} = {}) {
  const violations = [];
  for (const exception of boundaryExceptions) {
    for (const specifier of exception.specifiers) {
      const matched = matchedExceptions.some(
        (entry) =>
          entry.taskId === exception.taskId &&
          entry.from === exception.from &&
          entry.to === exception.to &&
          entry.specifier === specifier,
      );
      if (!matched) {
        violations.push({
          rule: "stale-boundary-exception",
          source: `${exception.from}->${exception.to}`,
          target: specifier,
          specifier,
          taskId: exception.taskId,
        });
      }
      if (!resolveWorkspaceSpecifier(specifier, { repositoryRoot })) {
        violations.push({
          rule: "unresolvable-boundary-exception",
          source: `${exception.from}->${exception.to}`,
          target: specifier,
          specifier,
          taskId: exception.taskId,
        });
      }
    }
  }
  return violations;
}

/**
 * Local TypeScript runtime dependency cycles.
 *
 * The TypeScript AST distinguishes erased type imports/exports from runtime
 * edges and avoids treating strings or comments as dependencies. Literal
 * dynamic import() remains a value edge because it loads the target module.
 * Workspace specifiers (`@pico/<pkg>[/subpath]`) are resolved through package
 * exports to `src`, so package-index self-references participate in the SCC.
 */
export function scanTypeScriptValueImportCycles({
  repositoryRoot = REPOSITORY_ROOT,
  cycleExceptions = KNOWN_VALUE_CYCLE_EXCEPTIONS,
  matchedExceptions,
} = {}) {
  const sourceFiles = SOURCE_ROOTS.flatMap((root) =>
    listSourceFiles(resolve(repositoryRoot, root)),
  );
  const sourceFileSet = new Set(sourceFiles);
  const adjacency = new Map(sourceFiles.map((file) => [file, new Set()]));

  for (const importer of sourceFiles) {
    const source = readFileSync(importer, "utf8");
    for (const specifier of parseTypeScriptValueImports(source, importer)) {
      const target =
        resolveImportPath(importer, specifier) ??
        resolveWorkspaceSpecifier(specifier, { repositoryRoot });
      if (target && sourceFileSet.has(target)) adjacency.get(importer).add(target);
    }
  }

  const exceptionByMembers = new Map(
    cycleExceptions.map((exception) => [[...exception.members].sort().join("\n"), exception]),
  );
  const violations = [];
  for (const component of stronglyConnectedComponents(adjacency)) {
    const hasSelfEdge = component.length === 1 && adjacency.get(component[0])?.has(component[0]);
    if (component.length < 2 && !hasSelfEdge) continue;
    const members = component.map((file) => normalizeRelativePath(file, repositoryRoot));
    const exception = exceptionByMembers.get([...members].sort().join("\n"));
    if (exception) {
      matchedExceptions?.push({ ...exception, members });
      continue;
    }
    const cycle = findCyclePath(component, adjacency);
    const source = normalizeRelativePath(cycle[0], repositoryRoot);
    violations.push({
      rule: "typescript-value-import-cycle",
      source,
      target: cycle.map((file) => normalizeRelativePath(file, repositoryRoot)).join(" -> "),
    });
  }
  return violations.sort((left, right) =>
    `${left.rule}|${left.source}|${left.target}`.localeCompare(
      `${right.rule}|${right.source}|${right.target}`,
    ),
  );
}

/**
 * Known cycle exceptions may not rot: a fixed cycle must fail the gate until its
 * owner task removes the entry.
 */
export function scanValueCycleExceptionIntegrity({
  cycleExceptions = KNOWN_VALUE_CYCLE_EXCEPTIONS,
  matchedExceptions = [],
} = {}) {
  return cycleExceptions
    .filter(
      (exception) =>
        !matchedExceptions.some(
          (matched) =>
            matched.taskId === exception.taskId &&
            matched.members.join("\n") === exception.members.join("\n"),
        ),
    )
    .map((exception) => ({
      rule: "stale-value-cycle-exception",
      source: [...exception.members].sort().join(" -> "),
      target: exception.taskId,
      taskId: exception.taskId,
    }));
}

/**
 * 包内实现不得从自身包 index 取值：index 只服务外部消费者，内部调用方必须走
 * 具体模块或相对路径，否则 index↔impl 会立刻退化成值循环（GOV-03）。
 * 动态 import 同样进入值边；纯类型导入被忽略。
 */
export function scanPackageIndexSelfImports({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const violations = [];
  const packagesRoot = resolve(repositoryRoot, "packages");
  if (!existsSync(packagesRoot)) return violations;
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const manifestPath = resolve(packagesRoot, entry.name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const { name: packageName } = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof packageName !== "string") continue;
    const sourceRoot = resolve(packagesRoot, entry.name, "src");
    if (!existsSync(sourceRoot)) continue;
    for (const file of listSourceFiles(sourceRoot)) {
      const source = readFileSync(file, "utf8");
      for (const specifier of parseTypeScriptValueImports(source, file)) {
        if (specifier !== packageName) continue;
        violations.push({
          rule: "package-index-self-import",
          source: normalizeRelativePath(file, repositoryRoot),
          target: packageName,
        });
      }
    }
  }
  return violations.sort((left, right) =>
    `${left.rule}|${left.source}|${left.target}`.localeCompare(
      `${right.rule}|${right.source}|${right.target}`,
    ),
  );
}

function parseTypeScriptValueImports(source, fileName) {
  const sourceFile = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  if (sourceFile.isDeclarationFile) return [];
  const specifiers = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (importDeclarationHasRuntimeValue(node)) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (exportDeclarationHasRuntimeValue(node)) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

function importDeclarationHasRuntimeValue(node) {
  const clause = node.importClause;
  if (!clause) return true;
  if (clause.isTypeOnly) return false;
  if (clause.name) return true;
  if (!clause.namedBindings || ts.isNamespaceImport(clause.namedBindings)) return true;
  return (
    clause.namedBindings.elements.length === 0 ||
    clause.namedBindings.elements.some((element) => !element.isTypeOnly)
  );
}

function exportDeclarationHasRuntimeValue(node) {
  if (node.isTypeOnly) return false;
  if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) return true;
  return (
    node.exportClause.elements.length === 0 ||
    node.exportClause.elements.some((element) => !element.isTypeOnly)
  );
}

function stronglyConnectedComponents(adjacency) {
  let nextIndex = 0;
  const indices = new Map();
  const lowLinks = new Map();
  const stack = [];
  const onStack = new Set();
  const components = [];

  const connect = (node) => {
    indices.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);

    for (const target of adjacency.get(node) ?? []) {
      if (!indices.has(target)) {
        connect(target);
        lowLinks.set(node, Math.min(lowLinks.get(node), lowLinks.get(target)));
      } else if (onStack.has(target)) {
        lowLinks.set(node, Math.min(lowLinks.get(node), indices.get(target)));
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return;
    const component = [];
    while (stack.length > 0) {
      const member = stack.pop();
      onStack.delete(member);
      component.push(member);
      if (member === node) break;
    }
    components.push(component.sort());
  };

  for (const node of [...adjacency.keys()].sort()) {
    if (!indices.has(node)) connect(node);
  }
  return components;
}

function findCyclePath(component, adjacency) {
  const members = new Set(component);
  const start = [...component].sort()[0];
  const visit = (node, path, inPath) => {
    for (const target of [...(adjacency.get(node) ?? [])]
      .filter((item) => members.has(item))
      .sort()) {
      if (target === start) return [...path, start];
      if (inPath.has(target)) continue;
      inPath.add(target);
      const found = visit(target, [...path, target], inPath);
      if (found) return found;
      inPath.delete(target);
    }
    return undefined;
  };
  return visit(start, [start], new Set([start])) ?? [...component.sort(), start];
}

/**
 * 横切原语唯一性：超时/排空原语应统一用 packages/runtime/src/deadline.ts 的
 * raceWithDeadline / raceWithDeadlineReject，不得在别处重新定义本地副本。
 * 纯原语（GOV-05/06）的唯一性由下方 CANONICAL_PRIMITIVES 统一约束。
 * 新增本地定义即违规（baseline 容纳过渡期存量，收敛后清空）。
 */
const CROSS_CUTTING_PRIMITIVES = [
  "settleWithinDeadline",
  "settlesWithin",
  "settleWithin",
  "withTimeout",
];

export function scanCrossCuttingDefinitions({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const sourceFiles = SOURCE_ROOTS.flatMap((root) =>
    listSourceFiles(resolve(repositoryRoot, root)),
  );
  const violations = [];
  for (const file of sourceFiles) {
    const source = stripComments(readFileSync(file, "utf8"));
    for (const name of CROSS_CUTTING_PRIMITIVES) {
      const pattern = new RegExp(`\\b(?:async\\s+)?function\\s+${name}\\b`, "g");
      const occurrenceCount = [...source.matchAll(pattern)].length;
      for (let occurrence = 0; occurrence < occurrenceCount; occurrence += 1) {
        violations.push({
          rule: "cross-cutting-duplicate-definition",
          source: normalizeRelativePath(file, repositoryRoot),
          target: name,
        });
      }
    }
  }
  return violations.sort((left, right) =>
    `${left.rule}|${left.source}|${left.target}`.localeCompare(
      `${right.rule}|${right.source}|${right.target}`,
    ),
  );
}

/**
 * 手写超时原语语义化检测：同文件内同时出现 `new Promise` 构造与 `setTimeout`
 * 调用即视为手写"Promise + 定时器"原语，应统一收敛到 Runtime deadline 模块。
 * 规则只拦截新引入的共现；既有平台/传输/移动端定时器由
 * HANDWRITTEN_TIMEOUT_WHITELIST 显式豁免。
 *
 * 白名单启动校验：每条路径必须存在（`stale-timeout-whitelist-entry`），
 * 因此删除迁移代码而不删白名单会立即失败。`*.generated.ts` 是构建时生成的
 * 第三方打包产物（如移动端 xterm HTML），不属于手写原语，直接跳过。
 *
 * 精确性说明：
 * - `new Promise` 可能以 new Promise<...> / new Promise(( 形式出现，取
 *   \bnew\s+Promise\s*[<(] 覆盖两种形态；
 * - `setTimeout` 以调用形态 setTimeout( 匹配，避开 ReturnType<typeof
 *   setTimeout> 这类类型位置的误匹配；
 * - stripComments 后字符串字面量误匹配已全仓评估：无任何文件依赖字符串
 *   字面量判定（"new Promise"/"setTimeout" 从不只出现在字符串里）。
 */
const NEW_PROMISE_TOKEN = /\bnew\s+Promise\s*[<(]/;
const SET_TIMEOUT_TOKEN = /\bsetTimeout\s*\(/;

export function scanHandwrittenTimeoutPrimitives({
  repositoryRoot = REPOSITORY_ROOT,
  whitelist = HANDWRITTEN_TIMEOUT_WHITELIST,
} = {}) {
  const violations = [];
  for (const [relativePath, reason] of whitelist) {
    if (!existsSync(resolve(repositoryRoot, relativePath))) {
      violations.push({
        rule: "stale-timeout-whitelist-entry",
        source: relativePath,
        target: reason,
      });
    }
  }
  const sourceFiles = SOURCE_ROOTS.flatMap((root) =>
    listSourceFiles(resolve(repositoryRoot, root)),
  );
  for (const file of sourceFiles) {
    const relative = normalizeRelativePath(file, repositoryRoot);
    if (relative.endsWith(".generated.ts")) continue;
    if (whitelist.has(relative)) continue;
    const source = stripComments(readFileSync(file, "utf8"));
    if (NEW_PROMISE_TOKEN.test(source) && SET_TIMEOUT_TOKEN.test(source)) {
      violations.push({
        rule: "handwritten-timeout-primitive",
        source: relative,
        target: "new Promise + setTimeout",
      });
    }
  }
  return violations.sort((left, right) =>
    `${left.rule}|${left.source}|${left.target}`.localeCompare(
      `${right.rule}|${right.source}|${right.target}`,
    ),
  );
}

/**
 * canonical 原语名唯一性：每个名字只允许在其 canonical 文件内被定义。
 * 只匹配"定义形态"（function 声明 / const|let 赋值），import 与调用形态天然不匹配
 * （import 后无 `=`，调用形态前无 function/const/let 关键字），因此
 * `import { raceWithDeadline }` 不算违规。
 */
const CANONICAL_PRIMITIVES = new Map([
  // GOV-08：async/deadline 原语统一在 @pico/core 定义；Node unref 版本在 runtime-host。
  ["waitForDelay", "packages/core/src/async.ts"],
  ["waitForAbortableDelay", "packages/core/src/async.ts"],
  ["scheduleDeadline", "packages/core/src/async.ts"],
  ["raceWithDeadline", "packages/core/src/async.ts"],
  ["raceWithDeadlineReject", "packages/core/src/async.ts"],
  ["scheduleUnrefDeadline", "packages/runtime-host/src/deadline.ts"],
  // GOV-06：格式化/稳定序列化纯原语统一到 @pico/core。
  ["formatBytes", "packages/core/src/text.ts"],
  ["stableStringify", "packages/core/src/json.ts"],
  // GOV-05：JSON/错误纯原语统一到 @pico/core。
  ["isRecord", "packages/core/src/json.ts"],
  ["errorMessage", "packages/core/src/errors.ts"],
  ["isNodeCode", "packages/core/src/errors.ts"],
  // GOV-27：错误类别与 finishReason 归一化只在 core 定义；各协议只做投影。
  ["ERROR_CATEGORIES", "packages/core/src/errors.ts"],
  ["ERROR_CATEGORY_PROFILES", "packages/core/src/errors.ts"],
  ["normalizeFinishReason", "packages/core/src/provider-errors.ts"],
  ["isTruncatedFinishReason", "packages/core/src/provider-errors.ts"],
  ["isFailedFinishReason", "packages/core/src/provider-errors.ts"],
]);

export function scanCanonicalPrimitiveRedefinitions({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const sourceFiles = SOURCE_ROOTS.flatMap((root) =>
    listSourceFiles(resolve(repositoryRoot, root)),
  );
  const violations = [];
  for (const file of sourceFiles) {
    const relative = normalizeRelativePath(file, repositoryRoot);
    const source = stripComments(readFileSync(file, "utf8"));
    for (const [name, canonicalFile] of CANONICAL_PRIMITIVES) {
      if (relative === canonicalFile) continue;
      const definitionPattern = new RegExp(
        `function\\s+${name}\\b|\\b(?:const|let)\\s+${name}\\s*=`,
      );
      if (definitionPattern.test(source)) {
        violations.push({
          rule: "canonical-primitive-redefinition",
          source: relative,
          target: name,
        });
      }
    }
  }
  return violations.sort((left, right) =>
    `${left.rule}|${left.source}|${left.target}`.localeCompare(
      `${right.rule}|${right.source}|${right.target}`,
    ),
  );
}

/**
 * GOV-34 方案 B：执行学习（execution-learning）只能是经验（task-experience）bounded context
 * 的证据子域，不得再次成为对等的第四域。
 *
 * 本门禁固定合并后的结构，而不是仅依赖评审：
 * - core 证据端口必须名为 `ExperienceEvidenceStore`，且 `TaskExperienceStore extends` 它；
 * - storage 只有一个经验实现 `SqliteExperienceStore implements TaskExperienceStore`；
 * - `SqliteMemoryItemStore` 只暴露一个 `taskExperiences` 端口，不允许再出现 `executionLearning` 字段；
 * - 经验 bounded context 的所有 SQLite DDL（`execution_learning_*` + `task_experience_*`）
 *   只能由 `experience-schema.ts` 声明。
 *
 * 物理表名保持不变（ADR-0015）：合并是语义/所有权收敛，不做 v21 迁移。
 */
const EXPERIENCE_DOMAIN_FILES = {
  evidenceContract: "packages/core/src/execution-learning-contracts.ts",
  experienceContract: "packages/core/src/task-experience-contracts.ts",
  experienceStore: "packages/storage/src/sqlite/execution-learning-store.ts",
  memoryStore: "packages/storage/src/sqlite/sqlite-memory-item-store.ts",
  schema: "packages/storage/src/sqlite/experience-schema.ts",
};
const EXPERIENCE_EVIDENCE_TABLES = [
  "execution_learning_control",
  "execution_learning_admissions",
  "execution_learning_native_facts",
  "execution_learning_candidates",
  "execution_learning_tickets",
  "execution_learning_jobs",
  "execution_learning_tombstones",
  "execution_learning_attempts",
  "execution_learning_items",
];
const EXPERIENCE_TABLES = [
  "task_experience_tasks",
  "task_experience_observations",
  "task_experience_reuse",
  "task_experience_actions",
];

export function scanExperienceDomainOwnership({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const violations = [];
  const read = (relativePath) => {
    const file = resolve(repositoryRoot, relativePath);
    return existsSync(file) ? stripComments(readFileSync(file, "utf8")) : undefined;
  };
  const report = (source, target) =>
    violations.push({ rule: "experience-domain-ownership", source, target });

  const evidence = read(EXPERIENCE_DOMAIN_FILES.evidenceContract);
  if (evidence === undefined || !/export\s+interface\s+ExperienceEvidenceStore\b/u.test(evidence))
    report(EXPERIENCE_DOMAIN_FILES.evidenceContract, "missing ExperienceEvidenceStore");
  // The evidence subdomain must not redeclare a peer store identity.
  if (evidence && /\b(?:interface|type)\s+ExecutionLearningStore\b/u.test(evidence))
    report(EXPERIENCE_DOMAIN_FILES.evidenceContract, "independent ExecutionLearningStore");

  const experience = read(EXPERIENCE_DOMAIN_FILES.experienceContract);
  if (
    experience === undefined ||
    !/export\s+interface\s+TaskExperienceStore\s+extends\s+ExperienceEvidenceStore\b/u.test(
      experience,
    )
  )
    report(EXPERIENCE_DOMAIN_FILES.experienceContract, "TaskExperienceStore must extend evidence");

  const store = read(EXPERIENCE_DOMAIN_FILES.experienceStore);
  if (
    store === undefined ||
    !/class\s+SqliteExperienceStore\s+implements\s+TaskExperienceStore\b/u.test(store)
  )
    report(EXPERIENCE_DOMAIN_FILES.experienceStore, "single SqliteExperienceStore");
  if (store && /\b(?:class|interface)\s+ExecutionLearningSqliteStore\b/u.test(store))
    report(EXPERIENCE_DOMAIN_FILES.experienceStore, "legacy ExecutionLearningSqliteStore");

  const memory = read(EXPERIENCE_DOMAIN_FILES.memoryStore);
  if (memory && /\breadonly\s+executionLearning\s*:/u.test(memory))
    report(EXPERIENCE_DOMAIN_FILES.memoryStore, "duplicate executionLearning port");
  if (memory && /\bget\s+taskExperiences\s*\(/u.test(memory))
    report(EXPERIENCE_DOMAIN_FILES.memoryStore, "taskExperiences alias getter");
  if (
    memory === undefined ||
    !/readonly\s+taskExperiences\s*:\s*SqliteExperienceStore\b/u.test(memory)
  )
    report(EXPERIENCE_DOMAIN_FILES.memoryStore, "single taskExperiences lifecycle port");

  const schema = read(EXPERIENCE_DOMAIN_FILES.schema);
  if (schema === undefined) {
    report(EXPERIENCE_DOMAIN_FILES.schema, "missing experience schema owner");
  } else {
    for (const table of [...EXPERIENCE_EVIDENCE_TABLES, ...EXPERIENCE_TABLES]) {
      if (!schema.includes(`CREATE TABLE ${table}(`))
        report(EXPERIENCE_DOMAIN_FILES.schema, `missing ${table}`);
    }
  }

  // No other storage file may declare experience DDL: one bounded context, one schema owner.
  for (const file of listSourceFiles(resolve(repositoryRoot, "packages/storage/src"))) {
    const relativePath = normalizeRelativePath(file, repositoryRoot);
    if (relativePath === EXPERIENCE_DOMAIN_FILES.schema) continue;
    const source = stripComments(readFileSync(file, "utf8"));
    if (/\bCREATE\s+TABLE\s+execution_learning_/u.test(source))
      report(relativePath, "execution_learning DDL outside experience-schema");
    if (/\bCREATE\s+TABLE\s+task_experience_/u.test(source))
      report(relativePath, "task_experience DDL outside experience-schema");
  }

  // Host composition must consume one experience port, never a peer evidence store.
  for (const relativePath of [
    "packages/pico-host/src/task-experience-runtime.ts",
    "packages/pico-host/src/execution-learning-runtime.ts",
    "packages/pico-host/src/execution-learning-worker.ts",
    "packages/pico-host/src/experience-feedback-runtime.ts",
  ]) {
    const source = read(relativePath);
    if (source && /\bexecutionLearning\s*:\s*(?:Pick|ExecutionLearning|Sqlite)/u.test(source))
      report(relativePath, "peer executionLearning composition field");
  }

  return violations.sort((left, right) =>
    `${left.rule}|${left.source}|${left.target}`.localeCompare(
      `${right.rule}|${right.source}|${right.target}`,
    ),
  );
}

const MODEL_PROCESS_ENTRYPOINTS = new Set([
  "packages/pico-host/src/bash-tool.ts",
  "packages/pico-host/src/background-manager.ts",
  "packages/pico-host/src/grep-tool.ts",
  "packages/pico-host/src/stdio-mcp-client.ts",
  "packages/pico-host/src/hooks/executors/executor.ts",
  "packages/pico-host/src/hooks/config/command-shell.ts",
  "packages/pico-host/src/code-intelligence/lsp-client.ts",
  "packages/pico-host/src/background-autonomous-policy.ts",
]);

/** 模型可触发的进程入口只能消费 ChildProcess 类型，实际启动必须收口到 launcher。 */
export function scanManagedProcessEntrypoints({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const violations = [];
  for (const relativePath of MODEL_PROCESS_ENTRYPOINTS) {
    const file = resolve(repositoryRoot, relativePath);
    if (!existsSync(file)) continue;
    const source = stripComments(readFileSync(file, "utf8"));
    for (const declaration of parseImportsFromSource(source)) {
      if (
        (declaration.specifier === "node:child_process" ||
          declaration.specifier === "child_process") &&
        !declaration.typeOnly
      ) {
        violations.push({
          rule: "model-process-bypasses-launcher",
          source: relativePath,
          target: declaration.specifier,
        });
      }
    }
    if (/\brequire\s*\(\s*["'](?:node:)?child_process["']\s*\)/u.test(source)) {
      violations.push({
        rule: "model-process-bypasses-launcher",
        source: relativePath,
        target: "require(child_process)",
      });
    }
  }
  return violations;
}

function printViolations(title, violations) {
  if (violations.length === 0) return;
  console.error(`[architecture-boundaries] ${title} (${violations.length})`);
  for (const violation of violations) {
    const specifier = violation.specifier ? ` (${violation.specifier})` : "";
    console.error(`  - ${violation.rule}: ${violation.source} -> ${violation.target}${specifier}`);
  }
}

const ROOT_PROCESS_ENTRYPOINTS = new Set([
  "src/cli/main.ts",
  "src/daemon/main.ts",
  "src/internal/headless-bootstrap-main.ts",
  "src/internal/headless-one-shot-main.ts",
]);

/** Root src is a finite set of executable shims, never a second module tree. */
export function scanRootSourceLayout({ repositoryRoot = REPOSITORY_ROOT } = {}) {
  const violations = [];
  const rootSource = resolve(repositoryRoot, "src");
  const visitFiles = (directory) =>
    existsSync(directory)
      ? readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
          if (["node_modules", "dist", "out"].includes(entry.name) || entry.name.startsWith(".")) {
            return [];
          }
          const path = resolve(directory, entry.name);
          return entry.isDirectory() ? visitFiles(path) : [path];
        })
      : [];
  for (const file of visitFiles(rootSource)) {
    const source = normalizeRelativePath(file, repositoryRoot);
    if (!ROOT_PROCESS_ENTRYPOINTS.has(source) && source !== "src/README.md") {
      violations.push({ rule: "root-source-not-entrypoint", source, target: "packages/*/src" });
    }
  }
  for (const directory of ["src", "apps", "packages", "tests", "scripts"]) {
    for (const file of visitFiles(resolve(repositoryRoot, directory))) {
      if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
      const source = normalizeRelativePath(file, repositoryRoot);
      const ast = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      const visit = (node) => {
        // Child-process scripts can hide imports in strings built from filesystem paths.
        // Check the statically known repository-relative forms without treating fixture
        // source strings or arbitrary temporary workspace paths as production imports.
        let sourcePath;
        if (
          ts.isCallExpression(node) &&
          ["join", "resolve"].includes(node.expression.getText(ast).split(".").at(-1)) &&
          node.arguments[0]?.getText(ast) === "process.cwd()" &&
          node.arguments.slice(1).every(ts.isStringLiteral)
        ) {
          sourcePath = resolve(repositoryRoot, ...node.arguments.slice(1).map((arg) => arg.text));
        } else if (
          ts.isNewExpression(node) &&
          node.expression.getText(ast) === "URL" &&
          node.arguments?.[0] &&
          ts.isStringLiteral(node.arguments[0]) &&
          node.arguments[1]?.getText(ast) === "import.meta.url" &&
          node.arguments[0].text.startsWith(".")
        ) {
          sourcePath = resolve(dirname(file), node.arguments[0].text);
        }
        if (sourcePath) {
          const target = normalizeRelativePath(sourcePath, repositoryRoot);
          if (
            target.startsWith("src/") &&
            !ROOT_PROCESS_ENTRYPOINTS.has(target.replace(/\.js$/, ".ts"))
          ) {
            violations.push({ rule: "root-source-path-reference", source, target });
          }
        }
        let specifier;
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
          specifier = node.moduleSpecifier;
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
          specifier = node.argument.literal;
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
          specifier = node.arguments[0];
        }
        if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith(".")) {
          const target = normalizeRelativePath(
            resolve(dirname(file), specifier.text),
            repositoryRoot,
          );
          if (target.startsWith("src/")) {
            violations.push({ rule: "root-source-import", source, target });
          } else if (!source.startsWith("tests/") && target.startsWith("tests/")) {
            violations.push({ rule: "production-imports-test-support", source, target });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  }
  return violations;
}

function printExceptions(title, exceptions) {
  if (exceptions.length === 0) return;
  const seen = new Set();
  const unique = exceptions.filter((exception) => {
    const key = `${exception.taskId}|${exception.from ?? ""}|${exception.to ?? ""}|${exception.specifier ?? exception.members?.join("->")}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  console.log(`[architecture-boundaries] ${title} (${unique.length})，仅随 owner 任务删除：`);
  for (const exception of unique) {
    const subject = exception.specifier ? ` (${exception.specifier})` : "";
    const edge = exception.from
      ? `${exception.from} -> ${exception.to}`
      : exception.members?.join(" -> ");
    console.log(`  - ${exception.taskId}: ${edge}${subject} — ${exception.reason}`);
  }
}

function printCliHostAllowlist() {
  console.log(
    `[architecture-boundaries] CLI→host 分类 allowlist (${CLI_HOST_IMPORT_ALLOWLIST.size})：`,
  );
  for (const [specifier, category] of CLI_HOST_IMPORT_ALLOWLIST) {
    console.log(`  - ${category}: ${specifier}`);
  }
}

function main() {
  if (process.argv.length > 2) {
    console.error("用法: node scripts/check-architecture-boundaries.mjs");
    process.exitCode = 2;
    return;
  }
  const matchedBoundaryExceptions = [];
  const matchedCycleExceptions = [];
  const violations = [
    ...scanRootSourceLayout(),
    ...scanArchitectureBoundaries(),
    ...scanWorkspacePackageBoundaries({ matchedExceptions: matchedBoundaryExceptions }),
    ...scanCliHostImports(),
    ...scanPackageIndexSelfImports(),
    ...scanTypeScriptValueImportCycles({ matchedExceptions: matchedCycleExceptions }),
    ...scanCrossCuttingDefinitions(),
    ...scanHandwrittenTimeoutPrimitives(),
    ...scanCanonicalPrimitiveRedefinitions(),
    ...scanExperienceDomainOwnership(),
    ...scanManagedProcessEntrypoints(),
    ...scanBoundaryExceptionIntegrity({ matchedExceptions: matchedBoundaryExceptions }),
    ...scanValueCycleExceptionIntegrity({ matchedExceptions: matchedCycleExceptions }),
  ];
  console.log(
    `[architecture-boundaries] 扫描 ${SOURCE_ROOTS.join(", ")}，发现 ${violations.length} 条受控边界记录。`,
  );
  printExceptions("已知边界例外", matchedBoundaryExceptions);
  printExceptions("已知值循环例外", matchedCycleExceptions);
  printCliHostAllowlist();
  printViolations("边界违规", violations);
  if (violations.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log("[architecture-boundaries] 通过：没有逆依赖。");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
