import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Every tracked generated artifact must be listed here with the generator that
// owns it. `tests/integration/engineering/generated-artifact-freshness.test.ts`
// asserts this list stays complete and that CI runs this gate.
const GENERATORS = [
  {
    artifacts: ["packages/pico-host/src/model-pricing.generated.ts"],
    script: "scripts/sync-model-pricing.mjs",
    regenerate: "node scripts/sync-model-pricing.mjs",
  },
  {
    artifacts: ["packages/pico-host/src/model-capabilities.generated.ts"],
    script: "scripts/sync-model-capabilities.mjs",
    regenerate: "node scripts/sync-model-capabilities.mjs",
  },
  {
    artifacts: [
      "apps/desktop/src/renderer/astryx-theme/pico.css",
      "apps/desktop/src/renderer/astryx-theme/pico.js",
      "apps/desktop/src/renderer/astryx-theme/pico.d.ts",
    ],
    script: "scripts/build-astryx-theme.mjs",
    regenerate: "npm run astryx:theme",
  },
];

const root = fileURLToPath(new URL("../", import.meta.url));

if (process.argv.includes("--list")) {
  console.log(JSON.stringify(GENERATORS, null, 2));
} else {
  const missing = GENERATORS.flatMap((generator) =>
    generator.artifacts.filter((artifact) => !existsSync(join(root, artifact))),
  );
  const failures = [];
  for (const generator of GENERATORS) {
    const result = spawnSync(process.execPath, [generator.script, "--check"], {
      cwd: root,
      stdio: "inherit",
    });
    if (result.status !== 0) failures.push(generator);
  }
  if (missing.length > 0) {
    console.error(`Generated artifacts are missing: ${missing.join(", ")}`);
    process.exitCode = 1;
  }
  if (failures.length > 0) {
    console.error(`\n${failures.length} generated artifact group(s) are stale:`);
    for (const failure of failures)
      console.error(`  ${failure.artifacts.join(", ")} → ${failure.regenerate}`);
    process.exitCode = 1;
  }
  if (process.exitCode !== 1) console.log("All generated artifacts are fresh.");
}
