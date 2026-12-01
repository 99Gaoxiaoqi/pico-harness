import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import { MEDIA_IMAGE_MAX_BYTES } from "@pico/core/media";
import { projectInlineMessageMedia } from "@pico/runtime/inline-message-media";

/**
 * GOV-18：storage 只负责持久化，不得吸收 Markdown/UI 内容语义。
 *
 * 迁移前 storage 依赖 `marked` 并在投影事务内解析 Markdown、发布 artifact 快照；
 * 这些断言在旧实现上失败（依赖存在 / import 越界），迁移后锁定边界。
 */

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const storageSourceRoot = join(repositoryRoot, "packages/storage/src");

const ALLOWED_SPECIFIER = [
  /^\.\.?\//u,
  /^node:/u,
  /^@pico\/core(?:\/|$)/u,
  /^@pico\/storage(?:\/|$)/u,
];

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(path)));
    else if (entry.name.endsWith(".ts")) files.push(path);
  }
  return files;
}

test("storage 源码 import 白名单只允许相对路径、node:、@pico/core 与自身包", async () => {
  const violations: string[] = [];
  for (const file of await sourceFiles(storageSourceRoot)) {
    const source = await readFile(file, "utf8");
    for (const imported of ts.preProcessFile(source, true, true).importedFiles) {
      if (!ALLOWED_SPECIFIER.some((pattern) => pattern.test(imported.fileName)))
        violations.push(`${file.slice(repositoryRoot.length + 1)} -> ${imported.fileName}`);
    }
  }
  assert.deepEqual(violations, [], "storage 禁止依赖 marked/UI/上层实现");
});

test("storage 不再声明 marked 或解析 Markdown 的内容依赖", async () => {
  const manifest = JSON.parse(
    await readFile(join(repositoryRoot, "packages/storage/package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  assert.deepEqual(
    Object.keys(manifest.dependencies ?? {}),
    ["@pico/core"],
    "storage 只允许依赖 @pico/core",
  );
});

test("Markdown 内嵌图片投影是纯函数：嵌套/代码/引用语义由调用方写入前决定", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY1kAAAAASUVORK5CYII=",
    "base64",
  );
  const uri = `data:image/png;base64,${png.toString("base64")}`;
  const content = [
    `\`![代码](${uri})\``,
    "",
    "> ![引用图片](" + uri + ")",
    "",
    "- ![列表图片](" + uri + ")",
    "",
    `[普通链接](${uri})`,
    "",
    "```md",
    `![代码块](${uri})`,
    "```",
  ].join("\n");

  const projection = projectInlineMessageMedia({ content, sessionId: "pure-media" });
  assert.match(projection.content, /> !\[引用图片\]\(pico:\/\/artifact\//u);
  assert.match(projection.content, /- !\[列表图片\]\(pico:\/\/artifact\//u);
  assert.ok(projection.content.includes(`\`![代码](${uri})\``), "行内代码保持原文");
  assert.ok(projection.content.includes(`[普通链接](${uri})`), "普通链接不是图片引用");
  assert.ok(projection.content.includes(`\`\`\`md\n![代码块](${uri})`), "围栏代码保持原文");
  assert.equal(projection.media.length, 1, "相同字节复用同一 artifact 身份");
  assert.equal(projection.media[0]!.alt, "引用图片");
  assert.equal(projection.artifacts.length, 1);
  assert.deepEqual(Buffer.from(projection.artifacts[0]!.content), png);
  assert.equal(projection.media[0]!.digest, projection.artifacts[0]!.digest);

  const again = projectInlineMessageMedia({
    content,
    sessionId: "pure-media",
    existing: [projection.media[0]!],
  });
  assert.deepEqual(again.content, projection.content, "投影是确定性的");
  assert.deepEqual(again.media, [], "已登记引用不重复产出");
  assert.deepEqual(again.artifacts, []);

  const invalid = projectInlineMessageMedia({
    content: `![错误](data:image/jpeg;base64,${png.toString("base64")})`,
    sessionId: "pure-media",
  });
  assert.equal(invalid.media.length, 0);
  assert.equal(invalid.artifacts.length, 0);
  assert.ok(invalid.content.includes("pico://unavailable"));

  const oversized = projectInlineMessageMedia({
    content: `![超限](data:image/png;base64,${Buffer.alloc(MEDIA_IMAGE_MAX_BYTES + 1).toString("base64")})`,
    sessionId: "pure-media",
  });
  assert.equal(oversized.media.length, 0);
  assert.ok(!oversized.content.includes("data:image/"));
});
