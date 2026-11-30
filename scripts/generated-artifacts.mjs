import { readFile } from "node:fs/promises";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));

/** Repository-relative POSIX path, so gate output is identical on every platform. */
export function artifactLabel(artifact) {
  return relative(repositoryRoot, fileURLToPath(artifact)).split(sep).join("/");
}

/** Windows checkouts are CRLF while generators write LF; compare logical lines. */
export function normalizeNewlines(text) {
  return text.replace(/\r\n/gu, "\n");
}

export function staleArtifactError({ artifact, detail, regenerate }) {
  return new Error(
    [
      `${artifactLabel(artifact)} is stale: ${detail}`,
      `Regenerate with: ${regenerate}`,
      "Never edit generated artifacts by hand.",
    ].join("\n"),
  );
}

async function readArtifact(artifact) {
  try {
    return await readFile(artifact, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Throws unless the tracked artifact still equals what its generator would emit. */
export async function assertGeneratedArtifactFresh({ artifact, expected, regenerate }) {
  const actual = await readArtifact(artifact);
  if (actual === undefined) {
    throw staleArtifactError({ artifact, detail: "the file is missing", regenerate });
  }
  const actualText = normalizeNewlines(actual);
  const expectedText = normalizeNewlines(expected);
  if (actualText === expectedText) return;
  throw staleArtifactError({
    artifact,
    detail: describeDifference(actualText, expectedText),
    regenerate,
  });
}

function describeDifference(actual, expected) {
  const actualLines = actual.split("\n");
  const expectedLines = expected.split("\n");
  const lineCount = Math.max(actualLines.length, expectedLines.length);
  for (let index = 0; index < lineCount; index += 1) {
    if (actualLines[index] === expectedLines[index]) continue;
    return [
      `line ${index + 1} differs`,
      `  expected ${clip(expectedLines[index])}`,
      `  actual   ${clip(actualLines[index])}`,
    ].join("\n");
  }
  return "content differs";
}

function clip(line) {
  if (line === undefined) return "<missing>";
  return JSON.stringify(line.length > 160 ? `${line.slice(0, 160)}…` : line);
}
