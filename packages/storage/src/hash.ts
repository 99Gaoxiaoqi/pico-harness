import { createHash } from "node:crypto";

/**
 * 一次性字节内容的 sha256 十六进制摘要。
 *
 * Storage 内部的唯一实现；流式摘要（边读边 `hash.update`）仍由调用方直接使用
 * `createHash`，因为那属于增量语义而非同一原语。
 */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
