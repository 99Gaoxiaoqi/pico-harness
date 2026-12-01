import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, platform as operatingSystemPlatform } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { parsePicoEnv } from "@pico/core/env";
import { canonicalizeWorkspacePath } from "./workspace-path.js";

// Workspace and device-local path composition is state-layout knowledge owned by Storage.

declare const workspaceIdBrand: unique symbol;

export type WorkspaceId = string & { readonly [workspaceIdBrand]: true };

export interface PicoProjectPaths {
  readonly root: string;
  readonly config: string;
  readonly commands: string;
  readonly skills: string;
  readonly agents: string;
  readonly hooks: string;
  readonly mcp: string;
  readonly plugins: string;
}

export interface PicoHomePaths {
  readonly root: string;
  /** Device-local defaults and provider registry shared by TUI and Desktop. */
  readonly userConfig: string;
  readonly commands: string;
  readonly skills: string;
  readonly agents: string;
  readonly hooks: string;
  /** User-level MCP definitions. Connections remain scoped to trusted foreground Runs. */
  readonly mcp: string;
  readonly plugins: string;
  readonly pluginData: string;
  readonly workspaces: string;
  readonly trustedWorkspaces: string;
  readonly trustedHooks: string;
  readonly fileHistory: string;
  readonly daemonWorkspaces: string;
}

export interface PicoWorkspacePaths {
  readonly id: WorkspaceId;
  readonly root: string;
  /** Immutable raw tool outputs and subagent reports (blob CAS; index rows live in pico.sqlite). */
  readonly evidence: string;
  readonly traces: string;
  /** Ephemeral fork staging directories owned by the fork operation coordinator. */
  readonly forkStaging: string;
  /** Managed local-scope Plugin installs, private to this workspace identity. */
  readonly plugins: string;
  readonly pluginState: string;
  readonly hookState: string;
}

export interface PicoPaths {
  readonly canonicalWorkDir: string;
  readonly project: PicoProjectPaths;
  readonly home: PicoHomePaths;
  readonly workspace: PicoWorkspacePaths;
}

export interface ResolvePicoPathsOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly picoHome?: string;
}

export interface ResolveCanonicalPicoHomeOptions extends ResolvePicoPathsOptions {
  readonly platform?: NodeJS.Platform;
}

export function resolvePicoHome(options: ResolvePicoPathsOptions = {}): string {
  const configured = options.picoHome ?? parsePicoEnv(options.env ?? process.env).PICO_HOME;
  return resolve(configured?.trim() || join(options.homeDir ?? homedir(), ".pico"));
}

/** Resolve the device-local state root to the physical, platform-canonical path. */
export function resolveCanonicalPicoHome(options: ResolveCanonicalPicoHomeOptions = {}): string {
  let physical = resolvePicoHome(options);
  try {
    physical = realpathSync.native(physical);
  } catch {
    // The directory may not exist before first launch; the normalized absolute path is stable.
  }
  const canonical = normalize(physical).normalize("NFC");
  return (options.platform ?? operatingSystemPlatform()) === "win32"
    ? canonical.toLowerCase()
    : canonical;
}

/** Runtime-owned isolated workspace allocated for one new Desktop task. */
export function resolvePicoIsolatedTemporaryWorkspace(
  instanceId: string,
  options: ResolvePicoPathsOptions = {},
): string {
  return join(resolvePicoHome(options), `temporary-workspace-${instanceId}`);
}

/** Only the host-owned task directory itself is a folder-mode boundary, not its ancestors. */
export function isPicoIsolatedTemporaryWorkspace(
  workspacePath: string,
  options: ResolvePicoPathsOptions = {},
): boolean {
  const canonical = canonicalizeWorkspacePath(workspacePath);
  return (
    canonicalizeWorkspacePath(dirname(canonical)) ===
      canonicalizeWorkspacePath(resolvePicoHome(options)) &&
    /^temporary-workspace-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      basename(canonical),
    )
  );
}

export { canonicalizeWorkspacePath } from "@pico/storage/workspace-path";

export function workspaceIdForPath(workDir: string): WorkspaceId {
  const canonical = canonicalizeWorkspacePath(workDir);
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 20);
  const label = basename(canonical)
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
  return `${label || "workspace"}-${hash}` as WorkspaceId;
}

export function resolvePicoPaths(
  workDir: string,
  options: ResolvePicoPathsOptions = {},
): PicoPaths {
  const canonicalWorkDir = canonicalizeWorkspacePath(workDir);
  const picoHome = resolvePicoHome(options);
  const workspaceId = workspaceIdForPath(canonicalWorkDir);
  const projectRoot = join(canonicalWorkDir, ".pico");
  const workspaceRoot = join(picoHome, "workspaces", workspaceId);

  return {
    canonicalWorkDir,
    project: {
      root: projectRoot,
      config: join(projectRoot, "config.json"),
      commands: join(projectRoot, "commands"),
      skills: join(projectRoot, "skills"),
      agents: join(projectRoot, "agents.yaml"),
      hooks: join(projectRoot, "hooks.json"),
      mcp: join(projectRoot, "mcp.json"),
      plugins: join(projectRoot, "plugins"),
    },
    home: {
      root: picoHome,
      userConfig: join(picoHome, "config.json"),
      commands: join(picoHome, "commands"),
      skills: join(picoHome, "skills"),
      agents: join(picoHome, "agents.yaml"),
      hooks: join(picoHome, "hooks.json"),
      mcp: join(picoHome, "mcp.json"),
      plugins: join(picoHome, "plugins"),
      pluginData: join(picoHome, "plugin-data"),
      workspaces: join(picoHome, "workspaces"),
      trustedWorkspaces: join(picoHome, "trusted-workspaces.json"),
      trustedHooks: join(picoHome, "trusted-hooks.json"),
      fileHistory: join(picoHome, "file-history"),
      daemonWorkspaces: join(picoHome, "daemon-workspaces.json"),
    },
    workspace: {
      id: workspaceId,
      root: workspaceRoot,
      evidence: join(workspaceRoot, "evidence"),
      traces: join(workspaceRoot, "traces"),
      forkStaging: join(workspaceRoot, "fork-staging"),
      plugins: join(workspaceRoot, "plugins"),
      pluginState: join(workspaceRoot, "plugins.json"),
      hookState: join(workspaceRoot, "hooks-state.json"),
    },
  };
}
