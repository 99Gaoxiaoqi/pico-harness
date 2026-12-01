import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import test from "node:test";

/**
 * GOV-30 命名门禁：目录表达业务域、文件名带域、前缀表达所有者。
 * 规则文本见 docs/architecture/naming.md。
 */
const repositoryRoot = resolve(import.meta.dirname, "../../..");
const SCAN_ROOTS = ["apps", "packages", "scripts", "tests"];
const SKIP_DIRECTORIES: Record<string, true> = {
  node_modules: true,
  ".git": true,
  dist: true,
  ".orca": true,
  output: true,
  build: true,
};
const CODE_EXTENSIONS: Record<string, true> = {
  ".ts": true,
  ".tsx": true,
  ".mts": true,
  ".cts": true,
};
const BARE_NAMES: Record<string, true> = {
  types: true,
  values: true,
  utils: true,
  helpers: true,
};

function collectCodeFiles(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES[entry.name]) collectCodeFiles(join(directory, entry.name), files);
    } else if (entry.isFile() && CODE_EXTENSIONS[extname(entry.name)]) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

test("生产与测试代码不新增裸 types/values/utils/helpers 文件", () => {
  const violations = SCAN_ROOTS.flatMap((root) => collectCodeFiles(join(repositoryRoot, root)))
    .filter(
      (file) => BARE_NAMES[file.slice(file.lastIndexOf(sep) + 1, file.lastIndexOf("."))] === true,
    )
    .map((file) => relative(repositoryRoot, file).split(sep).join("/"));

  assert.deepEqual(violations, [], `通用文件名必须按域改名（见 docs/architecture/naming.md）`);
});

test("pico-host 不再保留 input/ 杂物目录", () => {
  assert.equal(
    existsSync(join(repositoryRoot, "packages/pico-host/src/input")),
    false,
    "输入装配必须按业务域拆分到 config/documents/prompt，不得恢复 input/",
  );
});

test("包名只允许一个历史例外 pico-host，不新增 pico- 前缀", () => {
  const prefixed = readdirSync(join(repositoryRoot, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const manifestPath = join(repositoryRoot, "packages", entry.name, "package.json");
      if (!existsSync(manifestPath)) return [];
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string };
      return manifest.name?.startsWith("@pico/pico-") ? [manifest.name] : [];
    })
    .sort();

  assert.deepEqual(prefixed, ["@pico/pico-host"]);
});
