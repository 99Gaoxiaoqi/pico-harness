import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

/**
 * GOV-24：ConversationPage 只做路由/布局/域组合。
 *
 * 旧页面（2,133 行、裸 form 控件）必须继续沉淀到 conversation/ 下的 hook 与视图模块；
 * 页面回涨或重新引入未封装的控件时此测试失败。
 */

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const pagePath = resolve(repositoryRoot, "apps/desktop/src/renderer/pages/ConversationPage.tsx");
const PAGE_LINE_BUDGET = 1_560;

test("ConversationPage 保持拆分后的行数预算", async () => {
  const source = await readFile(pagePath, "utf8");
  const lineCount = source.split(/\r?\n/u).filter((line) => line.length > 0).length;
  assert.ok(
    lineCount <= PAGE_LINE_BUDGET,
    `ConversationPage 现有 ${lineCount} 行，超过预算 ${PAGE_LINE_BUDGET}；请把新增逻辑下沉到 conversation/ hook`,
  );
});

test("ConversationPage 不直接渲染裸表单控件，统一走 ui/primitives", async () => {
  const source = await readFile(pagePath, "utf8");
  const rawControl = /<(button|input|select|textarea)\b/u.exec(source);
  assert.equal(
    rawControl?.[0],
    undefined,
    `ConversationPage 使用了裸 <${rawControl?.[1]}>, 请改用 ui/primitives 的 Button/TextField/SelectField`,
  );
});
