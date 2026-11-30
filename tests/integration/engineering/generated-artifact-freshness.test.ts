import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const root = fileURLToPath(new URL("../../../", import.meta.url));

interface Generator {
  readonly artifacts: readonly string[];
  readonly script: string;
  readonly regenerate: string;
}

function run(script: string, cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
}

/** Copy one generator and its inputs into an isolated tree so a fixture can go stale. */
async function copyGenerator(script: string, artifact: string, inputs: readonly string[]) {
  const workspace = await mkdtemp(join(tmpdir(), "pico-freshness-"));
  for (const file of [script, "scripts/generated-artifacts.mjs", artifact, ...inputs]) {
    await cp(join(root, file), join(workspace, file), { recursive: true });
  }
  return {
    script: join(workspace, script),
    artifact: join(workspace, artifact),
    workspace,
  };
}

test("model data generators report the committed artifacts as fresh", () => {
  for (const script of ["scripts/sync-model-pricing.mjs", "scripts/sync-model-capabilities.mjs"]) {
    const result = run(script, root, "--check");
    assert.equal(result.status, 0, `${script} --check failed:\n${result.stderr}`);
  }
});

test("the pricing gate fails when an artifact is edited by hand", async () => {
  const fixture = await copyGenerator(
    "scripts/sync-model-pricing.mjs",
    "packages/pico-host/src/model-pricing.generated.ts",
    ["scripts/model-pricing/snapshot.json"],
  );
  const committed = await readFile(fixture.artifact, "utf8");
  const stale = committed.replace('"inputPerMillion": 10,', '"inputPerMillion": 11,');
  assert.notEqual(stale, committed, "fixture must be able to corrupt a price");
  await writeFile(fixture.artifact, stale);

  const result = run(fixture.script, fixture.workspace, "--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /model-pricing\.generated\.ts is stale/u);
  assert.match(result.stderr, /Regenerate with: node scripts\/sync-model-pricing\.mjs/u);
});

test("the capability gate fails when an artifact is edited by hand", async () => {
  const fixture = await copyGenerator(
    "scripts/sync-model-capabilities.mjs",
    "packages/pico-host/src/model-capabilities.generated.ts",
    ["scripts/model-capabilities/snapshot.json"],
  );
  const committed = await readFile(fixture.artifact, "utf8");
  const stale = committed.replace('"context":1000000', '"context":1000001');
  assert.notEqual(stale, committed, "fixture must be able to corrupt a capability");
  await writeFile(fixture.artifact, stale);

  const result = run(fixture.script, fixture.workspace, "--check");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /model-capabilities\.generated\.ts is stale/u);
  assert.match(result.stderr, /Regenerate with: node scripts\/sync-model-capabilities\.mjs/u);
});

test("the freshness gate covers every tracked generated artifact and runs in CI", async () => {
  const listed = run(join(root, "scripts/check-generated-freshness.mjs"), root, "--list");
  assert.equal(listed.status, 0, listed.stderr);
  const generators = JSON.parse(listed.stdout) as Generator[];

  assert.deepEqual(
    generators.flatMap((generator) => generator.artifacts).sort(),
    [
      "apps/desktop/src/renderer/astryx-theme/pico.css",
      "apps/desktop/src/renderer/astryx-theme/pico.d.ts",
      "apps/desktop/src/renderer/astryx-theme/pico.js",
      "packages/pico-host/src/model-capabilities.generated.ts",
      "packages/pico-host/src/model-pricing.generated.ts",
    ],
    "every tracked generated artifact needs a generator in the gate",
  );
  for (const generator of generators) {
    assert.ok(existsSync(join(root, generator.script)), `${generator.script} is missing`);
    for (const artifact of generator.artifacts)
      assert.ok(existsSync(join(root, artifact)), `${artifact} is missing`);
  }

  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.equal(manifest.scripts["check:freshness"], "node scripts/check-generated-freshness.mjs");

  const workflow = load(await readFile(join(root, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<string, { steps: { run?: string }[] }>;
  };
  const testJob = workflow.jobs.test;
  assert.ok(testJob, "CI must define a test job");
  const runs = testJob.steps.map((step) => step.run ?? "").join("\n");
  assert.match(runs, /npm run check:freshness/u, "CI must run the freshness gate");
});
