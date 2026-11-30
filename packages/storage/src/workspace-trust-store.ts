import { isRecord } from "@pico/core/json";
import type { WorkspaceTrustPrompt } from "@pico/core/workspace-trust-contract";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { VersionedJsonStore } from "./versioned-json-store.js";

const TRUST_STORE_VERSION = 1 as const;

export interface WorkspaceTrustStoreOptions {
  /** Host-owned user state directory; Storage never resolves a product home itself. */
  readonly userStateDirectory: string;
  readonly now?: () => Date;
}

interface TrustedWorkspaceRecord {
  readonly path: string;
  readonly trustedAt: string;
}

interface WorkspaceTrustFile {
  readonly version: typeof TRUST_STORE_VERSION;
  readonly workspaces: readonly TrustedWorkspaceRecord[];
}

/**
 * Durable user-level workspace trust store.  It protects file mode, symlink
 * shape, atomic publication, and concurrent mutations; trust policy belongs
 * to the Host layer.
 */
export class WorkspaceTrustStore {
  readonly directoryPath: string;
  readonly filePath: string;
  private readonly now: () => Date;
  private readonly store: VersionedJsonStore<WorkspaceTrustFile>;

  constructor(options: WorkspaceTrustStoreOptions) {
    this.directoryPath = options.userStateDirectory;
    this.filePath = join(this.directoryPath, "trusted-workspaces.json");
    this.now = options.now ?? (() => new Date());
    this.store = new VersionedJsonStore({
      filePath: this.filePath,
      decode: (value) => parseTrustFile(value, this.filePath),
      empty: emptyTrustFile,
    });
  }

  canonicalize(workspacePath: string): Promise<string> {
    return realpath(workspacePath);
  }

  async isTrusted(canonicalWorkspacePath: string): Promise<boolean> {
    const state = (await this.store.read()).value;
    return state.workspaces.some((record) => record.path === canonicalWorkspacePath);
  }

  async trust(canonicalWorkspacePath: string): Promise<void> {
    await this.setTrusted(canonicalWorkspacePath, true);
  }

  async setTrusted(canonicalWorkspacePath: string, trusted: boolean): Promise<void> {
    if (!isAbsolute(canonicalWorkspacePath)) {
      throw new Error(`工作区信任记录必须使用绝对真实路径: ${canonicalWorkspacePath}`);
    }
    await this.store.update((state) => {
      const exists = state.workspaces.some((record) => record.path === canonicalWorkspacePath);
      if (exists === trusted) return state;
      const workspaces = trusted
        ? [
            ...state.workspaces,
            { path: canonicalWorkspacePath, trustedAt: this.now().toISOString() },
          ]
        : state.workspaces.filter((record) => record.path !== canonicalWorkspacePath);
      return { version: TRUST_STORE_VERSION, workspaces };
    });
  }
}

function emptyTrustFile(): WorkspaceTrustFile {
  return { version: TRUST_STORE_VERSION, workspaces: [] };
}

export interface EnsureWorkspaceTrustedOptions {
  /** Missing interactive UI must fail closed rather than auto-trust a project. */
  readonly prompt?: WorkspaceTrustPrompt;
  /** Capability disclosure shown before asking for a decision. */
  readonly risks: readonly string[];
}

export type WorkspaceTrustResult =
  | { readonly status: "already-trusted"; readonly workspacePath: string }
  | { readonly status: "trusted-now"; readonly workspacePath: string };

/**
 * Shared trust gate over the durable store. Callers own the product defaults
 * (user-state directory, prompt surface, disclosure copy); this function owns
 * the decision semantics so CLI and daemon entry points cannot diverge.
 */
export async function ensureWorkspaceTrusted(
  store: WorkspaceTrustStore,
  workspacePath: string,
  options: EnsureWorkspaceTrustedOptions,
): Promise<WorkspaceTrustResult> {
  const canonicalWorkspacePath = await store.canonicalize(workspacePath);
  if (await store.isTrusted(canonicalWorkspacePath)) {
    return { status: "already-trusted", workspacePath: canonicalWorkspacePath };
  }

  if (!options.prompt) {
    throw new Error(
      `工作区尚未信任: ${canonicalWorkspacePath}。非交互环境不会自动信任项目；请先在交互式终端运行 pico 并确认工作区信任。`,
    );
  }

  const decision = await options.prompt.requestTrust({
    workspacePath: canonicalWorkspacePath,
    risks: options.risks,
  });
  if (decision !== "trust") {
    throw new Error(`已取消启动：工作区未被信任 (${canonicalWorkspacePath})`);
  }

  await store.trust(canonicalWorkspacePath);
  return { status: "trusted-now", workspacePath: canonicalWorkspacePath };
}

function parseTrustFile(value: unknown, filePath: string): WorkspaceTrustFile {
  if (!isRecord(value) || value["version"] !== TRUST_STORE_VERSION) {
    throw new Error(`工作区信任库格式无效: ${filePath}`);
  }
  const workspaces = value["workspaces"];
  if (!Array.isArray(workspaces)) {
    throw new Error(`工作区信任库缺少 workspaces 数组: ${filePath}`);
  }

  const records: TrustedWorkspaceRecord[] = [];
  for (const entry of workspaces) {
    if (
      !isRecord(entry) ||
      typeof entry["path"] !== "string" ||
      !isAbsolute(entry["path"]) ||
      typeof entry["trustedAt"] !== "string" ||
      Number.isNaN(Date.parse(entry["trustedAt"]))
    ) {
      throw new Error(`工作区信任库包含无效记录: ${filePath}`);
    }
    records.push({ path: entry["path"], trustedAt: entry["trustedAt"] });
  }
  return { version: TRUST_STORE_VERSION, workspaces: records };
}
