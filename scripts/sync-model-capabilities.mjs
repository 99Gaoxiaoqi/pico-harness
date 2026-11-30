import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { artifactLabel, assertGeneratedArtifactFresh } from "./generated-artifacts.mjs";

// models.dev is only contacted with --refresh. The committed snapshot keeps
// --check offline and deterministic, matching scripts/sync-model-pricing.mjs.
const snapshotPath = new URL("./model-capabilities/snapshot.json", import.meta.url);
const target = new URL(
  "../packages/pico-host/src/model-capabilities.generated.ts",
  import.meta.url,
);
const refresh = process.argv.includes("--refresh");
const typeDeclaration = `export const MODEL_CAPABILITY_CATALOG: readonly {
  readonly api: string;
  readonly model: string;
  readonly name?: string;
  readonly context?: number;
  readonly output?: number;
  readonly vision?: boolean;
  readonly reasoning?: boolean;
  readonly toolCall?: boolean;
}[]`;

function renderCatalog(rows) {
  const payload = JSON.stringify(rows);
  const hash = createHash("sha256").update(payload).digest("hex");
  return `// Generated from models.dev MIT data; Copyright (c) 2025 models.dev.
// See resources/licenses/models-dev.txt. SHA-256: ${hash}
// Regenerate: node scripts/sync-model-capabilities.mjs (offline); add --refresh to update.
// prettier-ignore
${typeDeclaration} = ${payload};
`;
}

/** Locale-independent order so regeneration is byte-identical on every machine. */
function compareRows(left, right) {
  if (left.api !== right.api) return left.api < right.api ? -1 : 1;
  if (left.model !== right.model) return left.model < right.model ? -1 : 1;
  const leftName = left.name ?? "";
  const rightName = right.name ?? "";
  if (leftName !== rightName) return leftName < rightName ? -1 : 1;
  return 0;
}

async function fetchRows() {
  const response = await fetch("https://models.dev/api.json", {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`models.dev HTTP ${response.status}`);
  const catalog = await response.json();
  const rows = [];
  for (const provider of Object.values(catalog)) {
    if (typeof provider.api !== "string" || !provider.api) continue;
    for (const [model, info] of Object.entries(provider.models ?? {})) {
      if (!info || typeof info !== "object") continue;
      const input = info.modalities?.input;
      rows.push({
        api: provider.api.replace(/\/+$/u, ""),
        model,
        ...(typeof info.name === "string" ? { name: info.name } : {}),
        ...(Number.isSafeInteger(info.limit?.context) && info.limit.context > 0
          ? { context: info.limit.context }
          : {}),
        ...(Number.isSafeInteger(info.limit?.output) && info.limit.output > 0
          ? { output: info.limit.output }
          : {}),
        ...(Array.isArray(input) ? { vision: input.includes("image") } : {}),
        ...(typeof info.reasoning === "boolean" ? { reasoning: info.reasoning } : {}),
        ...(typeof info.tool_call === "boolean" ? { toolCall: info.tool_call } : {}),
      });
    }
  }
  return rows;
}

async function readSnapshot() {
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8"));
  if (!Array.isArray(snapshot.rows) || snapshot.rows.length < 1000)
    throw new Error("Capability snapshot is missing or unexpectedly small");
  for (const row of snapshot.rows) {
    if (
      !row ||
      typeof row.api !== "string" ||
      row.api.length === 0 ||
      typeof row.model !== "string" ||
      row.model.length === 0
    )
      throw new Error(`Invalid capability identity: ${JSON.stringify(row)}`);
  }
  return snapshot;
}

async function checkCatalog() {
  const snapshot = await readSnapshot();
  return assertGeneratedArtifactFresh({
    artifact: target,
    expected: renderCatalog([...snapshot.rows].sort(compareRows)),
    regenerate: "node scripts/sync-model-capabilities.mjs",
  });
}

if (process.argv.includes("--check")) {
  try {
    await checkCatalog();
    console.log(`${artifactLabel(target)} is fresh`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else {
  const snapshot = refresh
    ? {
        source: "https://models.dev/api.json",
        provenance: `Refreshed ${new Date().toISOString()}`,
        rows: await fetchRows(),
      }
    : await readSnapshot();
  const rows = [...snapshot.rows].sort(compareRows);
  if (rows.length < 1000) throw new Error("Capability catalog is unexpectedly small");
  if (refresh) await writeFile(snapshotPath, `${JSON.stringify({ ...snapshot, rows }, null, 2)}\n`);
  await writeFile(target, renderCatalog(rows));
  console.log(`Generated ${rows.length} model capability records`);
}
