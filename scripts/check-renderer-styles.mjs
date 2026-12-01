import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Renderer design-system gate.
 *
 * Product CSS may only consume design tokens. This gate fails when a sheet
 * writes new raw colors, when `!important` lacks a cross-Astryx justification,
 * when raw pixel font sizes grow past the cap, or when a module outside
 * `ui/primitives.tsx` starts importing an Astryx form control directly.
 *
 * Existing debt is recorded in `scripts/renderer-style-baseline.json`; the
 * numbers may only shrink, and `--update` rewrites them after a migration.
 */

export const RENDERER_ROOT = "apps/desktop/src/renderer";
export const BASELINE_FILE = "scripts/renderer-style-baseline.json";

/** The Astryx theme build owns generated color data. */
const GENERATED_PREFIX = "astryx-theme/";

/** Above this, display type needs an explicit design decision, not a raw px value. */
export const MAX_PX_FONT_SIZE = 48;

/** Astryx controls that product modules must consume through `ui/primitives`. */
const GUARDED_ASTRYX_CONTROLS = [
  "Button",
  "CheckboxInput",
  "Selector",
  "Switch",
  "TextArea",
  "TextInput",
];

const PRIMITIVES_MODULE = "ui/primitives.tsx";

const HEX_COLOR = /#[0-9a-fA-F]{3,8}\b/gu;
const TOKEN_DECLARATION = /^\s*--[\w-]+\s*:/u;
const IMPORTANT_LOOKBACK_LINES = 16;
const PX_FONT_SIZE = /font-size\s*:\s*([0-9.]+)px/gu;

function toPosix(path) {
  return path.split(sep).join("/");
}

function walk(root, predicate) {
  const pending = [root];
  const files = [];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && predicate(entry.name)) files.push(path);
    }
  }
  return files.sort();
}

/** Every stylesheet the renderer ships, relative to the repository root. */
export function listRendererCss(repositoryRoot) {
  return walk(join(repositoryRoot, RENDERER_ROOT), (name) => name.endsWith(".css")).map((path) =>
    toPosix(relative(repositoryRoot, path)),
  );
}

function listRendererSources(repositoryRoot) {
  return walk(join(repositoryRoot, RENDERER_ROOT), (name) => /\.[cm]?tsx?$/u.test(name)).map(
    (path) => toPosix(relative(repositoryRoot, path)),
  );
}

/**
 * Line scanner that understands block comments and `@layer tokens` nesting so
 * token definitions are not counted as hardcoded colors.
 */
function scanCssText(file, source) {
  const result = { colors: 0, pxFontSizes: 0, important: [], oversizedFonts: [] };
  const comments = [];
  let inComment = false;
  let depth = 0;
  let tokensLayerDepth;
  for (const [index, raw] of source.split(/\r?\n/u).entries()) {
    let code = "";
    let comment = "";
    for (let cursor = 0; cursor < raw.length; cursor += 1) {
      const char = raw[cursor];
      if (inComment) {
        if (char === "*" && raw[cursor + 1] === "/") {
          inComment = false;
          cursor += 1;
        } else comment += char;
        continue;
      }
      if (char === "/" && raw[cursor + 1] === "*") {
        inComment = true;
        cursor += 1;
        continue;
      }
      code += char;
    }
    const lineNumber = index + 1;
    if (comment.trim()) comments.push({ line: lineNumber, text: comment });

    if (tokensLayerDepth === undefined && /@layer\s+tokens\s*\{/u.test(code)) {
      tokensLayerDepth = depth + 1;
    }
    const insideTokens = tokensLayerDepth !== undefined && depth >= tokensLayerDepth;
    depth += (code.match(/\{/gu) ?? []).length - (code.match(/\}/gu) ?? []).length;
    if (tokensLayerDepth !== undefined && depth < tokensLayerDepth) tokensLayerDepth = undefined;

    if (!insideTokens && !TOKEN_DECLARATION.test(code))
      result.colors += (code.match(HEX_COLOR) ?? []).length;
    if (code.includes("!important"))
      result.important.push({
        file,
        line: lineNumber,
        justified: comments.some(
          (entry) =>
            lineNumber - entry.line <= IMPORTANT_LOOKBACK_LINES && /astryx/iu.test(entry.text),
        ),
      });
    for (const [, size] of code.matchAll(PX_FONT_SIZE)) {
      result.pxFontSizes += 1;
      if (Number(size) > MAX_PX_FONT_SIZE)
        result.oversizedFonts.push({ file, line: lineNumber, size: Number(size) });
    }
  }
  return result;
}

function scannedStylesheets(repositoryRoot) {
  return listRendererCss(repositoryRoot)
    .filter((file) => !file.slice(`${RENDERER_ROOT}/`.length).startsWith(GENERATED_PREFIX))
    .map((file) => ({
      file,
      ...scanCssText(file, readFileSync(join(repositoryRoot, file), "utf8")),
    }));
}

export function scanStyles({ repositoryRoot }) {
  const colors = {};
  const pxFontSizes = {};
  const important = [];
  const oversizedFonts = [];
  for (const scan of scannedStylesheets(repositoryRoot)) {
    if (scan.colors > 0) colors[scan.file] = scan.colors;
    if (scan.pxFontSizes > 0) pxFontSizes[scan.file] = scan.pxFontSizes;
    important.push(...scan.important);
    oversizedFonts.push(...scan.oversizedFonts);
  }
  return { colors, pxFontSizes, important, oversizedFonts };
}

export function scanPrimitiveImports({ repositoryRoot }) {
  const imports = [];
  for (const file of listRendererSources(repositoryRoot)) {
    if (file.slice(`${RENDERER_ROOT}/`.length) === PRIMITIVES_MODULE) continue;
    const source = readFileSync(join(repositoryRoot, file), "utf8");
    if (
      GUARDED_ASTRYX_CONTROLS.some((control) =>
        new RegExp(`from\\s+["']@astryxdesign/core/${control}["']`, "u").test(source),
      )
    )
      imports.push(file);
  }
  return imports.sort();
}

export function readBaseline(repositoryRoot) {
  return JSON.parse(readFileSync(join(repositoryRoot, BASELINE_FILE), "utf8"));
}

function compareCounts(rule, baselineCounts, currentCounts, failures) {
  for (const file of new Set([...Object.keys(baselineCounts), ...Object.keys(currentCounts)])) {
    const allowed = baselineCounts[file] ?? 0;
    const current = currentCounts[file] ?? 0;
    if (current > allowed)
      failures.push(`${rule}: ${file} 从 ${allowed} 增至 ${current}（新增值必须改用 token）`);
    if (current < allowed)
      failures.push(`${rule}: ${file} 从 ${allowed} 降至 ${current}，请运行 --update 下调基线`);
  }
}

export function checkRendererStyles({ repositoryRoot }) {
  const baseline = readBaseline(repositoryRoot);
  const failures = [];
  const { colors, pxFontSizes, important, oversizedFonts } = scanStyles({ repositoryRoot });
  compareCounts("裸色值", baseline.colorLiterals, colors, failures);
  compareCounts("裸 px 字号", baseline.pxFontSizes, pxFontSizes, failures);
  for (const entry of important)
    if (!entry.justified)
      failures.push(
        `!important 缺少跨 Astryx 覆盖说明: ${entry.file}:${entry.line}（声明前 ${IMPORTANT_LOOKBACK_LINES} 行内需有 /* ... Astryx ... */）`,
      );
  for (const entry of oversizedFonts)
    failures.push(
      `字号超过 ${MAX_PX_FONT_SIZE}px 上限: ${entry.file}:${entry.line}（${entry.size}px）`,
    );
  const imports = scanPrimitiveImports({ repositoryRoot });
  for (const file of imports)
    if (!baseline.astryxPrimitiveImports.includes(file))
      failures.push(`绕过 ui/primitives 直接导入 Astryx 控件: ${file}`);
  for (const file of baseline.astryxPrimitiveImports)
    if (!imports.includes(file))
      failures.push(`基线中的 Astryx 直连已消失: ${file}，请运行 --update 下调基线`);
  return { failures, colors, pxFontSizes, important, imports };
}

export function buildBaseline({ repositoryRoot }) {
  const { colors, pxFontSizes } = scanStyles({ repositoryRoot });
  return {
    description:
      "renderer 设计系统门禁基线：裸色值/裸 px 字号只能下降；迁移后运行 node scripts/check-renderer-styles.mjs --update 重写。",
    colorLiterals: colors,
    pxFontSizes,
    astryxPrimitiveImports: scanPrimitiveImports({ repositoryRoot }),
  };
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--update")) {
    writeFileSync(
      join(root, BASELINE_FILE),
      `${JSON.stringify(buildBaseline({ repositoryRoot: root }), null, 2)}\n`,
    );
    console.log(`Updated ${BASELINE_FILE}.`);
  } else {
    const { failures, colors, pxFontSizes, important } = checkRendererStyles({
      repositoryRoot: root,
    });
    if (failures.length > 0) {
      console.error("Renderer style gate failed:\n");
      for (const failure of failures) console.error(`  ${failure}`);
      process.exitCode = 1;
    } else {
      const colorTotal = Object.values(colors).reduce((total, count) => total + count, 0);
      const pxTotal = Object.values(pxFontSizes).reduce((total, count) => total + count, 0);
      console.log(
        `Renderer style gate passed: ${colorTotal} 裸色值 / ${pxTotal} 裸 px 字号 / ${important.length} 条 !important（均有说明）。`,
      );
    }
  }
}
