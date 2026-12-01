import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";
import ts from "typescript";

/**
 * GOV-15：`@deprecated` 只允许出现在字段/成员上。
 *
 * 模块级弃用说明意味着还有一个旧入口让人继续使用；迁移完成后调用方应直指权威实现，
 * 旧导出直接删除。此测试在现有旧适配器（如 product-tool-registry）上失败，在删除后通过。
 */

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const SCAN_ROOTS = ["apps", "packages", "src"];
const SKIP_DIRECTORIES: Record<string, true> = {
  node_modules: true,
  dist: true,
  ".git": true,
  ".orca": true,
  output: true,
};

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (SKIP_DIRECTORIES[entry.name]) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(path)));
    } else if (/\.[cm]?tsx?$/u.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(path);
    }
  }
  return files;
}

function deprecatedModuleStatements(file: string, sourceText: string): string[] {
  const source = ts.createSourceFile(file, sourceText, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const visit = (node: ts.Node): void => {
    if (node.parent && ts.isSourceFile(node.parent)) {
      const deprecated = ts.getJSDocTags(node).some((tag) => tag.tagName.text === "deprecated");
      if (deprecated) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        violations.push(`${relative(repositoryRoot, file).split(sep).join("/")}:${line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
}

test("模块级导出不得使用 @deprecated；字段/成员级说明仍允许", async () => {
  const violations: string[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of await sourceFiles(join(repositoryRoot, root))) {
      const source = await readFile(file, "utf8");
      if (!source.includes("@deprecated")) continue;
      violations.push(...deprecatedModuleStatements(file, source));
    }
  }
  assert.deepEqual(
    violations,
    [],
    "删除旧模块及其导出；调用方应直接指向权威实现（字段级 @deprecated 不受此限制）",
  );
});
