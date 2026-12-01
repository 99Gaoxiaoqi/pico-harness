import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { extname, join, relative, resolve, sep } from "node:path";
import test from "node:test";

interface PackageSurfaceBaseline {
  budget: number;
  keys: string[];
  allowlist: Record<string, string>;
}

interface ExportSurfaceBaseline {
  description: string;
  packages: Record<string, PackageSurfaceBaseline>;
}

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const baseline = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "export-surface.baseline.json"), "utf8"),
) as ExportSurfaceBaseline;

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const SCAN_ROOTS = ["apps", "packages", "scripts", "src", "tests"];
const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "dist", ".orca", "output"]);
const SPECIFIER_PATTERN = /(?:from|import|require|resolve)\s*\(?\s*(["'])(@pico\/[^"'\s]+)\1/g;

function collectCodeFiles(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRECTORIES.has(entry.name)) collectCodeFiles(join(directory, entry.name), files);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) {
      files.push(join(directory, entry.name));
    }
  }
  return files;
}

const codeFiles = SCAN_ROOTS.flatMap((root) => collectCodeFiles(join(repositoryRoot, root))).map(
  (file) => relative(repositoryRoot, file).split(sep).join("/"),
);

/** Package subpath specifiers consumed from outside the owning package. */
function externalSpecifiers(packageName: string): Set<string> {
  const bareName = packageName.slice("@pico/".length);
  const prefix = "@pico/" + bareName;
  const specifiers = new Set<string>();
  for (const file of codeFiles) {
    if (file.startsWith(`packages/${bareName}/`)) continue;
    const source = readFileSync(join(repositoryRoot, file), "utf8");
    for (const match of source.matchAll(SPECIFIER_PATTERN)) {
      const specifier = match[2]!;
      if (!specifier.startsWith(prefix)) continue;
      const subpath = specifier.slice(prefix.length);
      if (subpath === "") {
        specifiers.add(".");
        continue;
      }
      if (!subpath.startsWith("/")) continue;
      specifiers.add("./" + subpath.slice(1).replace(/\.js$/u, ""));
    }
  }
  return specifiers;
}

function hasExternalConsumer(key: string, specifiers: Set<string>): boolean {
  if (!key.includes("*")) return specifiers.has(key);
  const prefix = "./" + key.slice(2, key.indexOf("*"));
  for (const specifier of specifiers) {
    if (specifier.startsWith(prefix) && specifier !== prefix) return true;
  }
  return false;
}

test("workspace export surface respects budgets and per-entry consumer rules", () => {
  for (const [packageName, surface] of Object.entries(baseline.packages)) {
    const manifest = JSON.parse(
      readFileSync(
        resolve(repositoryRoot, `packages/${packageName.slice("@pico/".length)}/package.json`),
        "utf8",
      ),
    ) as { exports?: Record<string, unknown> };
    const keys = Object.keys(manifest.exports ?? {});
    const specifiers = externalSpecifiers(packageName);
    const allowed = new Set(Object.keys(surface.allowlist));

    assert.ok(
      keys.length <= surface.budget,
      `${packageName} exports ${keys.length} entries, over budget ${surface.budget}; raise the budget only with a documented reason`,
    );

    for (const key of keys) {
      const allowReason = surface.allowlist[key];
      if (!surface.keys.includes(key)) {
        assert.ok(
          allowReason && allowReason.trim().length > 0,
          `${packageName}${key.slice(1)} is a new export; add it to export-surface.baseline.json allowlist with a reason`,
        );
      }
      if (key.includes("*")) {
        assert.ok(
          allowReason,
          `${packageName}${key.slice(1)} is a wildcard export; wildcards require an allowlist reason`,
        );
      }
      assert.ok(
        hasExternalConsumer(key, specifiers) || allowReason,
        `${packageName}${key.slice(1)} has no external consumer; delete the export or allowlist it with a reason`,
      );
    }

    for (const key of allowed) {
      assert.ok(
        keys.includes(key),
        `${packageName}${key.slice(1)} allowlist entry is stale; the export no longer exists`,
      );
    }
  }
});

test("export surface baseline matches manifests and budgets", () => {
  for (const [packageName, surface] of Object.entries(baseline.packages)) {
    const manifest = JSON.parse(
      readFileSync(
        resolve(repositoryRoot, `packages/${packageName.slice("@pico/".length)}/package.json`),
        "utf8",
      ),
    ) as { exports?: Record<string, unknown> };
    const keys = Object.keys(manifest.exports ?? {});

    assert.equal(
      surface.budget,
      keys.length,
      `${packageName} budget must equal the recorded baseline key count`,
    );

    for (const key of surface.keys) {
      assert.ok(
        keys.includes(key),
        `${packageName}${key.slice(1)} is missing from package.json; update the baseline after pruning`,
      );
    }

    for (const key of Object.keys(surface.allowlist)) {
      assert.equal(
        typeof surface.allowlist[key],
        "string",
        `${packageName}${key.slice(1)} allowlist reason must be text`,
      );
    }
  }
});
