import { createHash } from "node:crypto";
import {
  inspectMediaBytes,
  MEDIA_IMAGE_MAX_BYTES,
  MEDIA_MAX_REFERENCES,
  type RuntimeMediaReference,
} from "@pico/core/media";

/** Immutable artifact bytes produced by inline projection; the host owns publishing. */
export interface InlineMessageMediaArtifact {
  readonly artifactId: string;
  readonly title: string;
  readonly mimeType: string;
  readonly digest: string;
  readonly content: Uint8Array;
}

export interface InlineMessageMediaProjection {
  readonly content: string;
  readonly media: readonly RuntimeMediaReference[];
  readonly artifacts: readonly InlineMessageMediaArtifact[];
}

interface InlineImageToken {
  readonly hrefStart: number;
  readonly hrefEnd: number;
  readonly next: number;
  readonly alt: string;
  readonly mimeType: string;
  readonly base64: string;
}

const INLINE_IMAGE_MIMES: Record<string, true> = {
  png: true,
  jpeg: true,
  gif: true,
  webp: true,
  avif: true,
};
const MAX_HREF_LENGTH = Math.ceil(MEDIA_IMAGE_MAX_BYTES / 3) * 4 + 64;

/**
 * Recover only embedded passive images; never read paths or fetch URLs.
 *
 * Pure and linear: a code-aware Markdown scan plus deterministic sha256
 * identities, with no storage, filesystem or network access. Callers persist
 * `artifacts` and attach `media` to the message before writing it, so the
 * persistence layer never parses Markdown.
 */
export function projectInlineMessageMedia(input: {
  readonly content: string;
  readonly sessionId: string;
  readonly existing?: readonly RuntimeMediaReference[];
}): InlineMessageMediaProjection {
  if (!input.content.includes("data:image/"))
    return { content: input.content, media: [], artifacts: [] };
  const registered = [...(input.existing ?? [])];
  const media: RuntimeMediaReference[] = [];
  const artifacts: InlineMessageMediaArtifact[] = [];
  const code = codeRanges(input.content);
  let rewritten = "";
  let cursor = 0;
  let bang = input.content.indexOf("![");
  while (bang >= 0) {
    const token = readInlineImage(input.content, bang);
    if (!token || insideCode(code, bang) || escaped(input.content, bang)) {
      bang = input.content.indexOf("![", bang + 2);
      continue;
    }
    let destination = "pico://unavailable";
    const bytes =
      registered.length < MEDIA_MAX_REFERENCES && token.base64.length <= MAX_HREF_LENGTH
        ? Buffer.from(token.base64, "base64")
        : undefined;
    const inspected = bytes && inspectMediaBytes(bytes);
    if (
      bytes &&
      bytes.length > 0 &&
      bytes.length <= MEDIA_IMAGE_MAX_BYTES &&
      bytes.toString("base64") === token.base64 &&
      inspected?.kind === "image" &&
      inspected.mimeType === `image/${token.mimeType}`
    ) {
      const digest = createHash("sha256").update(bytes).digest("hex");
      const artifactId = `media:${createHash("sha256").update(`${input.sessionId}\0image\0${digest}`).digest("hex")}`;
      destination = `pico://artifact/${encodeURIComponent(artifactId)}`;
      if (!registered.some((ref) => ref.artifactId === artifactId)) {
        const reference: RuntimeMediaReference = {
          artifactId,
          kind: "image",
          alt: token.alt.slice(0, 2048),
          mimeType: inspected.mimeType,
          sizeBytes: bytes.length,
          digest,
          source: destination,
        };
        registered.push(reference);
        media.push(reference);
        artifacts.push({
          artifactId,
          title: token.alt.slice(0, 256) || "回复图片",
          mimeType: inspected.mimeType,
          digest,
          content: bytes,
        });
      }
    }
    rewritten += input.content.slice(cursor, token.hrefStart) + destination;
    cursor = token.hrefEnd;
    bang = input.content.indexOf("![", token.next);
  }
  return {
    content: rewritten + input.content.slice(cursor),
    media,
    artifacts,
  };
}

/** Parse `![alt](<data:image/…;base64,…>)` without regex over the payload. */
function readInlineImage(content: string, bang: number): InlineImageToken | undefined {
  let index = bang + 2;
  const altStart = index;
  while (index < content.length && index - altStart <= 2048) {
    const char = content[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "]") break;
    if (char === "\n") return undefined;
    index += 1;
  }
  if (content[index] !== "]") return undefined;
  const alt = content.slice(altStart, index);
  index += 1;
  if (content[index] !== "(") return undefined;
  index += 1;
  while (content[index] === " " || content[index] === "\t") index += 1;
  const angled = content[index] === "<";
  if (angled) index += 1;
  const hrefStart = index;
  if (!content.startsWith("data:image/", hrefStart)) return undefined;
  const mimeEnd = content.indexOf(";", hrefStart + 11);
  if (mimeEnd < 0 || mimeEnd - hrefStart > 64) return undefined;
  const mimeType = content.slice(hrefStart + 11, mimeEnd);
  if (!INLINE_IMAGE_MIMES[mimeType] || !content.startsWith(";base64,", mimeEnd))
    return undefined;
  index = mimeEnd + 8;
  while (index < content.length && isBase64(content[index]!)) index += 1;
  const hrefEnd = index;
  const base64 = content.slice(mimeEnd + 8, hrefEnd);
  if (angled) {
    if (content[index] !== ">") return undefined;
    index += 1;
  }
  while (content[index] === " " || content[index] === "\t") index += 1;
  const quote = content[index];
  if (quote === '"' || quote === "'" || quote === "(") {
    const close = quote === "(" ? ")" : quote;
    index += 1;
    while (index < content.length && content[index] !== close && content[index] !== "\n") {
      if (content[index] === "\\") index += 1;
      index += 1;
    }
    if (content[index] !== close) return undefined;
    index += 1;
    while (content[index] === " " || content[index] === "\t") index += 1;
  }
  if (content[index] !== ")") return undefined;
  return { hrefStart, hrefEnd, next: index + 1, alt, mimeType, base64 };
}

function isBase64(char: string): boolean {
  const code = char.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 43 ||
    code === 47 ||
    code === 61
  );
}

/** Fenced code blocks and inline code spans never describe rendered media. */
function codeRanges(content: string): readonly (readonly [number, number])[] {
  const ranges: Array<[number, number]> = [];
  let lineStart = 0;
  while (lineStart < content.length) {
    const lineEnd = content.indexOf("\n", lineStart);
    const stop = lineEnd < 0 ? content.length : lineEnd;
    const fence = /^ {0,3}(`{3,}|~{3,})/u.exec(content.slice(lineStart, stop));
    if (!fence) {
      lineStart = lineEnd < 0 ? content.length : lineEnd + 1;
      continue;
    }
    const marker = fence[1]!;
    const char = marker[0]!;
    let close = content.length;
    let cursor = lineEnd < 0 ? content.length : lineEnd + 1;
    while (cursor < content.length) {
      const nextEnd = content.indexOf("\n", cursor);
      const nextStop = nextEnd < 0 ? content.length : nextEnd;
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(content.slice(cursor, nextStop));
      if (closing && closing[1]![0] === char && closing[1]!.length >= marker.length) {
        close = nextEnd < 0 ? content.length : nextEnd + 1;
        break;
      }
      cursor = nextEnd < 0 ? content.length : nextEnd + 1;
    }
    ranges.push([lineStart, close]);
    lineStart = close;
  }
  ranges.sort((left, right) => left[0] - right[0]);
  let index = 0;
  let fenceIndex = 0;
  while (index < content.length) {
    while (fenceIndex < ranges.length && index >= ranges[fenceIndex]![1]) fenceIndex += 1;
    const fence = ranges[fenceIndex];
    if (fence && index >= fence[0]) {
      index = fence[1];
      continue;
    }
    if (content[index] !== "`") {
      index += 1;
      continue;
    }
    const limit = fence ? fence[0] : content.length;
    let run = 0;
    while (content[index + run] === "`") run += 1;
    let cursor = index + run;
    let closed = false;
    while (cursor < limit) {
      if (content[cursor] !== "`") {
        cursor += 1;
        continue;
      }
      let closing = 0;
      while (content[cursor + closing] === "`") closing += 1;
      if (closing === run) {
        ranges.push([index, cursor + closing]);
        index = cursor + closing;
        closed = true;
        break;
      }
      cursor += closing;
    }
    if (!closed) index += run;
  }
  return ranges.sort((left, right) => left[0] - right[0]);
}

function insideCode(ranges: readonly (readonly [number, number])[], offset: number): boolean {
  for (const [start, end] of ranges) {
    if (offset < start) return false;
    if (offset < end) return true;
  }
  return false;
}

function escaped(content: string, offset: number): boolean {
  let backslashes = 0;
  while (offset - backslashes - 1 >= 0 && content[offset - backslashes - 1] === "\\")
    backslashes += 1;
  return backslashes % 2 === 1;
}
