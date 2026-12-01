import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  BASELINE_FILE,
  checkRendererStyles,
  MAX_PX_FONT_SIZE,
  scanPrimitiveImports,
} from "../../../scripts/check-renderer-styles.mjs";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const rendererRoot = "apps/desktop/src/renderer";

/** Minimal repository tree the gate can scan, with an explicit baseline. */
async function createFixture(
  files: Readonly<Record<string, string>>,
  baseline: Readonly<{
    colorLiterals?: Record<string, number>;
    pxFontSizes?: Record<string, number>;
    astryxPrimitiveImports?: readonly string[];
  }>,
) {
  const root = await mkdtemp(join(tmpdir(), "pico-renderer-styles-"));
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), contents);
  }
  await mkdir(join(root, "scripts"), { recursive: true });
  await writeFile(
    join(root, BASELINE_FILE),
    JSON.stringify({
      colorLiterals: {},
      pxFontSizes: {},
      astryxPrimitiveImports: [],
      ...baseline,
    }),
  );
  return root;
}

test("提交的 renderer 样式与基线一致，且基线只记录未迁移的色值", () => {
  const result = checkRendererStyles({ repositoryRoot });
  assert.deepEqual(result.failures, []);
  const baseline = JSON.parse(readFileSync(join(repositoryRoot, BASELINE_FILE), "utf8")) as {
    colorLiterals: Record<string, number>;
  };
  // Token 层是唯一允许出现十六进制字面量的地方，迁移过的文件必须为 0。
  assert.equal(baseline.colorLiterals[`${rendererRoot}/styles.css`], undefined);
  assert.equal(baseline.colorLiterals[`${rendererRoot}/workbar-panels/ToolPanels.css`], undefined);
  assert.ok(
    Object.values(baseline.colorLiterals).reduce((total, count) => total + count, 0) < 100,
    "未迁移色值总量应继续下降",
  );
  assert.ok(
    result.important.every((entry) => entry.justified),
    "每条 !important 都需要跨 Astryx 覆盖说明",
  );
});

test("门禁拒绝新增裸色值、无说明 !important、超限字号和绕过原语", async (context) => {
  const root = await createFixture(
    {
      [`${rendererRoot}/styles.css`]: [
        "@layer tokens {",
        "  :root {",
        "    --canvas: #ffffff;",
        "  }",
        "}",
        ".panel { color: #123456; }",
        `.title { font-size: ${MAX_PX_FONT_SIZE + 16}px; }`,
        ".toggle { display: flex !important; }",
        "",
      ].join("\n"),
      [`${rendererRoot}/pages/Bypass.tsx`]: [
        'import { Button } from "@astryxdesign/core/Button";',
        "export const Bypass = () => <Button label='x' />;",
        "",
      ].join("\n"),
    },
    {},
  );
  context.after(() => rm(root, { recursive: true, force: true }));

  const { failures } = checkRendererStyles({ repositoryRoot: root });
  assert.ok(
    failures.some((failure) => failure.includes("裸色值") && failure.includes("styles.css")),
    failures.join("\n"),
  );
  assert.ok(
    failures.some((failure) => failure.includes("!important") && failure.includes("styles.css")),
    failures.join("\n"),
  );
  assert.ok(
    failures.some((failure) => failure.includes(`超过 ${MAX_PX_FONT_SIZE}px 上限`)),
    failures.join("\n"),
  );
  assert.ok(
    failures.some((failure) => failure.includes("绕过 ui/primitives")),
    failures.join("\n"),
  );
});

test("token 定义、说明过的 !important 与原语导入可通过门禁", async (context) => {
  const root = await createFixture(
    {
      [`${rendererRoot}/styles.css`]: [
        "@layer tokens {",
        "  :root {",
        "    --canvas: #ffffff;",
        "  }",
        "}",
        ".panel { color: var(--canvas); }",
        "/* 覆盖 Astryx 面板布局 */",
        ".toggle { display: flex !important; }",
        "",
      ].join("\n"),
      [`${rendererRoot}/pages/UsesPrimitives.tsx`]: [
        'import { Button } from "../ui/primitives.js";',
        "export const UsesPrimitives = () => <Button>保存</Button>;",
        "",
      ].join("\n"),
    },
    {},
  );
  context.after(() => rm(root, { recursive: true, force: true }));

  assert.deepEqual(checkRendererStyles({ repositoryRoot: root }).failures, []);
  assert.deepEqual(scanPrimitiveImports({ repositoryRoot: root }), []);
});
