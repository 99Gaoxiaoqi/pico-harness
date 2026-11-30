import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import type { RuntimeMediaReference } from "@pico/core/media";
import { registeredMedia as desktopRegisteredMedia } from "@pico/protocol";
import { registeredMedia as mobileRegisteredMedia } from "@pico/protocol/mobile";
import { referencedMediaIds as desktopReferencedMediaIds } from "../../../apps/desktop/src/renderer/conversation/MarkdownText.js";
import {
  referencedMediaIds as mobileReferencedMediaIds,
  parseMarkdown as mobileParseMarkdown,
} from "../../../apps/mobile/src/markdown.js";

/**
 * GOV-12：Desktop 与 Mobile 必须共用 protocol 的唯一 media 匹配实现。
 *
 * 这些断言在迁移前会失败（protocol 无导出、两份本地实现可独立漂移），迁移后锁定
 * “未登记 scheme 永不返回引用”的共享安全语义。
 */

const repositoryRoot = resolve(import.meta.dirname, "../../..");

const image: RuntimeMediaReference = {
  artifactId: "image 1",
  kind: "image",
  alt: "图表",
  mimeType: "image/png",
  sizeBytes: 100,
  digest: "a".repeat(64),
  source: "./chart.png",
};

const video: RuntimeMediaReference = {
  ...image,
  artifactId: "video",
  kind: "video",
  alt: "演示",
  mimeType: "video/mp4",
  source: "file:///workspace/demo.mp4",
};

/** The model may echo any scheme as `source`; only exact registered identity may match. */
const forged: RuntimeMediaReference = {
  ...image,
  artifactId: "forged",
  source: "https://example.com/private.png",
};
const forgedPicoSource: RuntimeMediaReference = {
  ...image,
  artifactId: "forged-pico",
  source: "pico://artifact/unknown",
};
const media = [image, video, forged, forgedPicoSource];

test("registeredMedia 只接受登记身份，未登记 scheme 永不返回引用", () => {
  assert.equal(desktopRegisteredMedia, mobileRegisteredMedia, "两端入口必须是同一实现");
  const registered = desktopRegisteredMedia("pico://artifact/image%201", media);
  assert.equal(registered, image);
  assert.equal(desktopRegisteredMedia("./chart.png", media), image);
  assert.equal(desktopRegisteredMedia("file:///workspace/demo.mp4", media), video);
  for (const destination of [
    "pico://artifact/unknown",
    "pico://artifact/../secret",
    "pico://evidence/session/hash",
    "https://example.com/private.png",
    "http://example.com/private.png",
    "data:text/html,unsafe",
    "javascript:alert(1)",
    "//example.com/private.png",
    "",
  ])
    assert.equal(
      desktopRegisteredMedia(destination, media),
      undefined,
      `${destination || "<empty>"} 不得映射到媒体引用`,
    );
});

test("Desktop 与 Mobile 的 referencedMediaIds 都通过统一匹配拒绝未登记链接", () => {
  const text = [
    "![登记](pico://artifact/image%201) [视频](file:///workspace/demo.mp4)",
    "![伪造](pico://artifact/unknown) [远程](https://example.com/private.png)",
    "[数据](data:text/html,unsafe) [脚本](javascript:alert(1))",
    "[协议相对](//example.com/private.png)",
  ].join("\n\n");
  const expected = new Set([image.artifactId, video.artifactId]);
  assert.deepEqual(desktopReferencedMediaIds(text, media), expected);
  assert.deepEqual(mobileReferencedMediaIds(text, media), expected);
  const mobileDocument = JSON.stringify(mobileParseMarkdown(text, media));
  assert.equal(mobileDocument.includes("forged"), false);
  assert.equal(mobileDocument.includes("forged-pico"), false);
});

test("Desktop 与 Mobile 不得重建本地 registeredMedia 实现", () => {
  for (const path of [
    "apps/desktop/src/renderer/conversation/MarkdownText.tsx",
    "apps/mobile/src/markdown.ts",
  ]) {
    const source = readFileSync(join(repositoryRoot, path), "utf8");
    assert.doesNotMatch(source, /function registeredMedia\b/u, `${path} 不得定义本地匹配实现`);
    assert.match(source, /from "@pico\/protocol(?:\/mobile)?"/u, `${path} 必须导入共享实现`);
  }
});
