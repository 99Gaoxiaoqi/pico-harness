import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

/**
 * GOV-04 防回归：所有 TypeScript 入口必须继承同一个根 tsconfig.base.json，
 * 且严格开关只在 base 中声明，避免各包再次漂移。
 */
const repositoryRoot = resolve(import.meta.dirname, "../../..");
const baseConfigPath = join(repositoryRoot, "tsconfig.base.json");
const strictFlags = [
  "strict",
  "exactOptionalPropertyTypes",
  "noUnusedLocals",
  "noUnusedParameters",
  "noUncheckedIndexedAccess",
  "noImplicitReturns",
  "noFallthroughCasesInSwitch",
  "noImplicitOverride",
  "forceConsistentCasingInFileNames",
] as const;

interface Tsconfig {
  readonly extends?: string | readonly string[];
  readonly compilerOptions?: Readonly<Record<string, unknown>>;
}

const readTsconfig = (path: string): Tsconfig => JSON.parse(readFileSync(path, "utf8")) as Tsconfig;

const resolveExtends = (fromPath: string, specifier: string): string | undefined => {
  if (!specifier.startsWith(".")) return undefined;
  const candidate = resolve(dirname(fromPath), specifier);
  if (existsSync(candidate)) return candidate;
  const withJson = `${candidate}.json`;
  return existsSync(withJson) ? withJson : undefined;
};

const parentPaths = (path: string): readonly string[] => {
  const specifier = readTsconfig(path).extends;
  const list = typeof specifier === "string" ? [specifier] : (specifier ?? []);
  return list
    .map((entry) => resolveExtends(path, entry))
    .filter((entry): entry is string => entry !== undefined);
};

const effectiveCompilerOptions = (path: string): Readonly<Record<string, unknown>> => {
  let options: Record<string, unknown> = {};
  for (const parent of parentPaths(path)) {
    options = { ...options, ...effectiveCompilerOptions(parent) };
  }
  return { ...options, ...readTsconfig(path).compilerOptions };
};

const extendsBase = (path: string, visited = new Set<string>()): boolean => {
  if (resolve(path) === baseConfigPath) return true;
  if (visited.has(path)) return false;
  visited.add(path);
  return parentPaths(path).some((parent) => extendsBase(parent, visited));
};

const configPaths = (): readonly string[] => {
  const packageConfigs = readdirSync(join(repositoryRoot, "packages"), {
    withFileTypes: true,
  })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(repositoryRoot, "packages", entry.name, "tsconfig.json"))
    .filter((path) => existsSync(path));
  return [
    join(repositoryRoot, "tsconfig.json"),
    join(repositoryRoot, "tsconfig.build.json"),
    join(repositoryRoot, "tsconfig.tests.json"),
    ...packageConfigs,
    join(repositoryRoot, "apps/desktop/tsconfig.main.json"),
    join(repositoryRoot, "apps/desktop/tsconfig.preload.json"),
    join(repositoryRoot, "apps/desktop/tsconfig.renderer.json"),
    join(repositoryRoot, "apps/mobile/tsconfig.json"),
  ];
};

test("根 tsconfig.base.json 声明全部严格开关", () => {
  const options = readTsconfig(baseConfigPath).compilerOptions ?? {};
  for (const flag of strictFlags) assert.equal(options[flag], true, `${flag} must be true in base`);
});

test("所有 TypeScript 入口继承根 base", () => {
  for (const path of configPaths()) {
    assert.ok(extendsBase(path), `${path} must extend tsconfig.base.json`);
    const effective = effectiveCompilerOptions(path);
    for (const flag of strictFlags) {
      assert.equal(effective[flag], true, `${path} must inherit ${flag}=true`);
    }
  }
});

test("严格开关只在根 base 声明", () => {
  for (const path of configPaths()) {
    const options = readTsconfig(path).compilerOptions ?? {};
    for (const flag of strictFlags) {
      assert.equal(
        Object.hasOwn(options, flag),
        false,
        `${path} must not redeclare ${flag}; change tsconfig.base.json instead`,
      );
    }
  }
});
