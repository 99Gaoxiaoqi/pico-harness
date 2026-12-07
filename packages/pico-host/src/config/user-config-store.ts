import { createHash, randomUUID } from "node:crypto";
import { isRecord } from "@pico/core/json";
import { waitForDelay } from "@pico/core/async";
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import {
  normalizePicoSubagentSettings,
  type PicoSubagentSettings,
} from "@pico/protocol/subagent-settings";
import { renameWithTransientRetry, syncDirectory } from "@pico/storage";
import { resolvePicoHome } from "@pico/storage/pico-paths";
import type { ModelProviderConfig } from "../provider/model-router.js";
import {
  MEMORY_AUTO_RECALL_SCOPES,
  MEMORY_RECALL_MODES,
  MEMORY_RECALL_TRIGGER_POLICIES,
  type MemoryAutoRecallScope,
  type MemoryRecallMode,
  type MemoryRecallTriggerPolicy,
} from "@pico/core/atomic-memory-runtime-contracts";
import { parseModelProviderConfigs, parseModelRouteId } from "./pico-config.js";

const USER_CONFIG_VERSION = 1 as const;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const LOCK_RETRY_MS = 10;
const TRANSIENT_LOCK_IO_CODES: Record<string, true> = {
  EPERM: true,
  EACCES: true,
  EBUSY: true,
};
const TRANSIENT_LOCK_IO_ATTEMPTS = 6;
const USER_CONFIG_TEMPORARY_NAME =
  /^\.config\.json\.[1-9]\d*\.\d+\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/u;

export const EMPTY_USER_CONFIG_REVISION = sha256("");

export type PicoCollaborationMode = "agent" | "plan" | "research";
export type PicoPermissionMode = "ask" | "auto" | "full-access";
export type PicoOrchestrationMode = "default" | "graph" | "swarm";

export interface PicoUserConfigDefaults {
  readonly modelRouteId?: string;
  readonly collaborationMode?: PicoCollaborationMode;
  readonly orchestrationMode?: PicoOrchestrationMode;
  readonly permissionMode?: PicoPermissionMode;
  readonly thinkingEffort?: string;
  readonly webSearch?: { readonly enabled: boolean; readonly source: "model" | "external" };
  readonly memory?: {
    readonly recallMode?: MemoryRecallMode;
    readonly recallShadow?: boolean;
    readonly autoRecallScope?: MemoryAutoRecallScope;
    readonly autoMaxItems?: number;
    readonly autoMaxTokens?: number;
    readonly recallTriggerPolicy?: MemoryRecallTriggerPolicy;
    readonly recallTriggerNoHits?: number;
    readonly recallTriggerMaxSkips?: number;
    readonly recallDecayFactor?: number;
  };
}

export interface PicoUserConfigV1 {
  readonly version: typeof USER_CONFIG_VERSION;
  readonly defaults?: PicoUserConfigDefaults;
  readonly providers: Readonly<Record<string, UserModelProviderConfig>>;
  readonly subagents?: PicoSubagentSettings;
}

/** User-file-only Provider shape. EffectiveConfig and ModelRoute never expose this secret. */
export interface UserModelProviderConfig extends ModelProviderConfig {
  readonly apiKey?: string;
}

export type PicoUserConfig = PicoUserConfigV1;

export interface UserConfigSnapshot {
  readonly config: PicoUserConfig;
  /** Lowercase SHA-256 of the exact file bytes, or SHA-256("") when absent. */
  readonly revision: string;
}

export interface UserConfigWriteOptions {
  readonly expectedRevision: string;
}

export interface UserConfigStoreOptions {
  readonly picoHome?: string | undefined;
  readonly lockTimeoutMs?: number | undefined;
  readonly staleLockMs?: number | undefined;
}

export class UserConfigRevisionConflictError extends Error {
  readonly code = "CONFIG_REVISION_CONFLICT" as const;

  constructor(
    readonly expectedRevision: string,
    readonly actualRevision: string,
  ) {
    super(`用户配置已更改: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = "UserConfigRevisionConflictError";
  }
}

export class UserConfigLockTimeoutError extends Error {
  readonly code = "CONFIG_LOCK_TIMEOUT" as const;

  constructor(readonly lockPath: string) {
    super(`等待用户配置写锁超时: ${lockPath}`);
    this.name = "UserConfigLockTimeoutError";
  }
}

export class UserConfigLockLostError extends Error {
  readonly code = "CONFIG_LOCK_LOST" as const;

  constructor(readonly lockPath: string) {
    super(`用户配置写锁所有权已丢失: ${lockPath}`);
    this.name = "UserConfigLockLostError";
  }
}

interface UserConfigLockRecord {
  readonly version: 1;
  readonly token: string;
  readonly pid: number;
  readonly acquiredAt: number;
}

interface UserConfigLockIdentity {
  readonly token: string;
  readonly dev: number;
  readonly ino: number;
}

interface UserConfigLockSnapshot {
  readonly dev: number;
  readonly ino: number;
  readonly raw: string;
  readonly mtimeMs: number;
  readonly record?: UserConfigLockRecord;
}

interface AcquiredUserConfigLock {
  readonly handle: FileHandle;
  readonly identity: UserConfigLockIdentity;
}

/**
 * Device-local configuration shared by TUI and Desktop.
 *
 * Mutations hold a cooperative lock only while rechecking the revision and atomically replacing
 * config.json. Plaintext Provider keys are accepted only in this user-owned 0600 file; callers
 * must project Provider metadata through EffectiveConfig before exposing it to diagnostics or UI.
 */
export class UserConfigStore {
  readonly directoryPath: string;
  readonly filePath: string;
  readonly lockPath: string;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private temporaryRecoveryComplete = false;
  private temporaryRecoveryFlight?: Promise<void>;

  constructor(options: UserConfigStoreOptions = {}) {
    this.directoryPath = options.picoHome ?? resolvePicoHome();
    this.filePath = join(this.directoryPath, "config.json");
    this.lockPath = join(this.directoryPath, ".config.json.lock");
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  }

  async read(): Promise<UserConfigSnapshot> {
    await this.secureDirectory();
    await this.recoverTemporaryFilesOnce();
    return this.readUnlocked();
  }

  async write(
    config: PicoUserConfig,
    options: UserConfigWriteOptions,
  ): Promise<UserConfigSnapshot> {
    const normalized = parseUserConfig(config, this.filePath);
    return this.withWriteLock(async (lock) => {
      await this.removeAbandonedTemporaryFiles(lock);
      this.temporaryRecoveryComplete = true;
      const current = await this.readUnlocked();
      if (options.expectedRevision !== current.revision) {
        throw new UserConfigRevisionConflictError(options.expectedRevision, current.revision);
      }
      await this.writeConfigAtomic(normalized, async () => {
        await this.assertOwnedLock(lock);
        await this.assertWritableTarget();
        const latest = await this.readUnlocked();
        if (options.expectedRevision !== latest.revision) {
          throw new UserConfigRevisionConflictError(options.expectedRevision, latest.revision);
        }
        await this.assertOwnedLock(lock);
      });
      return this.readUnlocked();
    });
  }

  private async readUnlocked(): Promise<UserConfigSnapshot> {
    let metadata;
    try {
      metadata = await lstat(this.filePath);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        return { config: emptyUserConfig(), revision: EMPTY_USER_CONFIG_REVISION };
      }
      throw error;
    }
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error(`用户配置必须是普通文件，不能是符号链接: ${this.filePath}`);
    }

    let handle: FileHandle | undefined;
    try {
      handle = await open(this.filePath, "r");
      const openedMetadata = await handle.stat();
      if (
        !openedMetadata.isFile() ||
        openedMetadata.dev !== metadata.dev ||
        openedMetadata.ino !== metadata.ino
      ) {
        throw new Error(`读取用户配置时文件已被替换: ${this.filePath}`);
      }
      // Windows chmod changes the read-only attribute, not the ACL. A read must not
      // mutate a config file while another process is atomically replacing it.
      if (process.platform !== "win32") await handle.chmod(FILE_MODE);
      const raw = await handle.readFile("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (error) {
        throw new Error(`用户配置 JSON 已损坏: ${this.filePath}`, { cause: error });
      }
      return { config: parseUserConfig(parsed, this.filePath), revision: sha256(raw) };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /**
   * A crash can leave a plaintext atomic-write temporary behind. Recovery must acquire the same
   * cooperative lock as writers: an unlocked directory sweep could otherwise delete a live
   * writer's not-yet-published file. Concurrent reads on one store share one recovery attempt.
   */
  private async recoverTemporaryFilesOnce(): Promise<void> {
    if (this.temporaryRecoveryComplete) return;
    if (this.temporaryRecoveryFlight) return this.temporaryRecoveryFlight;
    const recovery = this.withWriteLock(async (lock) => {
      await this.removeAbandonedTemporaryFiles(lock);
      this.temporaryRecoveryComplete = true;
    });
    this.temporaryRecoveryFlight = recovery;
    try {
      await recovery;
    } finally {
      if (this.temporaryRecoveryFlight === recovery) delete this.temporaryRecoveryFlight;
    }
  }

  private async removeAbandonedTemporaryFiles(lock: UserConfigLockIdentity): Promise<void> {
    await this.assertOwnedLock(lock);
    const names = await readdir(this.directoryPath);
    let removed = false;
    for (const name of names) {
      if (!USER_CONFIG_TEMPORARY_NAME.test(name)) continue;
      const path = join(this.directoryPath, name);
      let before;
      try {
        before = await lstat(path);
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) continue;
        throw error;
      }
      if (before.isSymbolicLink() || !before.isFile()) {
        throw new Error(`用户配置临时文件必须是普通文件，不能是符号链接或其他类型: ${path}`);
      }
      await this.assertOwnedLock(lock);
      let current;
      try {
        current = await lstat(path);
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) continue;
        throw error;
      }
      if (current.isSymbolicLink() || !current.isFile() || !sameFile(before, current)) {
        throw new Error(`清理用户配置临时文件时目标已变化: ${path}`);
      }
      await unlink(path);
      removed = true;
    }
    if (removed) await syncDirectory(this.directoryPath);
  }

  private async withWriteLock<T>(
    operation: (lock: UserConfigLockIdentity) => Promise<T>,
  ): Promise<T> {
    await this.secureDirectory();
    const deadline = Date.now() + this.lockTimeoutMs;
    let acquired: AcquiredUserConfigLock | undefined;
    while (acquired === undefined) {
      try {
        acquired = await this.acquireWriteLock();
      } catch (error) {
        // Windows AV/indexers intermittently deny the create, read, or replace of
        // the lock file. Those are contention, not terminal: retry within the same
        // deadline budget instead of surfacing EPERM to the caller.
        if (!isErrnoCode(error, "EEXIST") && !isTransientLockIo(error)) throw error;
        if (isErrnoCode(error, "EEXIST") && (await this.removeStaleLock())) continue;
        if (Date.now() >= deadline) throw new UserConfigLockTimeoutError(this.lockPath);
        await waitForDelay(LOCK_RETRY_MS);
      }
    }

    try {
      return await operation(acquired.identity);
    } finally {
      await acquired.handle.close().catch(() => undefined);
      await this.releaseOwnedLock(acquired.identity);
    }
  }

  private async acquireWriteLock(): Promise<AcquiredUserConfigLock> {
    const token = randomUUID();
    const handle = await open(this.lockPath, "wx", FILE_MODE);
    const metadata = await handle.stat();
    const identity = { token, dev: metadata.dev, ino: metadata.ino };
    try {
      const record: UserConfigLockRecord = {
        version: 1,
        token,
        pid: process.pid,
        acquiredAt: Date.now(),
      };
      await handle.writeFile(`${JSON.stringify(record)}\n`, "utf8");
      await handle.sync();
      await this.assertOwnedLock(identity);
      return { handle, identity };
    } catch (error) {
      await handle.close().catch(() => undefined);
      await this.removeLockByIdentity(identity, false);
      throw error;
    }
  }

  private async removeStaleLock(): Promise<boolean> {
    const snapshot = await this.readLockSnapshot(this.lockPath);
    if (snapshot === undefined) return true;
    if (snapshot.record === undefined) return false;
    if (Date.now() - snapshot.mtimeMs < this.staleLockMs) return false;
    // Age only makes a lock eligible for inspection. A live owner is authoritative even when a
    // write is paused longer than the stale threshold.
    if (isProcessAlive(snapshot.record.pid)) return false;
    return this.claimAndRemoveLock(snapshot, "stale");
  }

  private async releaseOwnedLock(identity: UserConfigLockIdentity): Promise<void> {
    await this.removeLockByIdentity(identity, true);
  }

  private async removeLockByIdentity(
    identity: UserConfigLockIdentity,
    requireToken: boolean,
  ): Promise<void> {
    const snapshot = await this.readLockSnapshot(this.lockPath);
    if (snapshot === undefined || !matchesIdentity(snapshot, identity, requireToken)) return;
    await this.claimAndRemoveLock(snapshot, "release", requireToken);
  }

  private async claimAndRemoveLock(
    expected: UserConfigLockSnapshot,
    purpose: "release" | "stale",
    requireToken = true,
  ): Promise<boolean> {
    const claimPath = `${this.lockPath}.${purpose}-${sha256(
      `${expected.dev}:${expected.ino}:${sha256(expected.raw)}`,
    )}`;
    let createdClaim = false;
    let matchedClaim = false;
    try {
      // The hard-link pins the expected inode while the two identity checks prevent a delayed
      // reclaimer from deleting a successor lock. An existing matching claim may be reused after
      // its creator crashed; otherwise one abandoned claim could make the lock unrecoverable.
      try {
        await link(this.lockPath, claimPath);
        createdClaim = true;
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return true;
        if (!isErrnoCode(error, "EEXIST")) throw error;
      }

      const claimed = await this.readLockSnapshot(claimPath);
      if (claimed === undefined || !matchesSnapshot(claimed, expected, requireToken)) return false;
      matchedClaim = true;
      const current = await this.readLockSnapshot(this.lockPath);
      if (current === undefined) return true;
      if (!matchesSnapshot(current, expected, requireToken)) return false;

      await unlink(this.lockPath).catch((error: unknown) => {
        if (!isErrnoCode(error, "ENOENT")) throw error;
      });
      return true;
    } finally {
      if (createdClaim || matchedClaim) {
        await unlink(claimPath).catch(() => undefined);
      }
    }
  }

  private async assertOwnedLock(identity: UserConfigLockIdentity): Promise<void> {
    const snapshot = await this.readLockSnapshot(this.lockPath);
    if (snapshot === undefined || !matchesIdentity(snapshot, identity, true)) {
      throw new UserConfigLockLostError(this.lockPath);
    }
  }

  private async readLockSnapshot(path: string): Promise<UserConfigLockSnapshot | undefined> {
    let before;
    try {
      before = await retryTransientLockIo(() => lstat(path));
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    }
    if (before.isSymbolicLink() || !before.isFile()) {
      throw new Error(`用户配置写锁必须是普通文件: ${path}`);
    }

    let handle: FileHandle | undefined;
    try {
      try {
        handle = await retryTransientLockIo(() => open(path, "r"));
      } catch (error) {
        // A cooperating writer can release its lock after the metadata check.
        if (isErrnoCode(error, "ENOENT")) return undefined;
        throw error;
      }
      const opened = await handle.stat();
      if (!sameFile(before, opened)) return undefined;
      const raw = await handle.readFile("utf8");
      let after;
      try {
        after = await lstat(path);
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return undefined;
        throw error;
      }
      if (!sameFile(opened, after)) return undefined;
      const record = parseLockRecord(raw);
      return {
        dev: opened.dev,
        ino: opened.ino,
        raw,
        mtimeMs: opened.mtimeMs,
        ...(record !== undefined ? { record } : {}),
      };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async writeConfigAtomic(
    config: PicoUserConfig,
    beforePublish: () => Promise<void>,
  ): Promise<void> {
    const temporaryPath = join(
      this.directoryPath,
      `.config.json.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
    );
    let handle: FileHandle | undefined;
    let published = false;
    try {
      handle = await open(temporaryPath, "wx", FILE_MODE);
      await handle.writeFile(`${JSON.stringify(config, null, 2)}\n`, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;

      // The lock protects cooperating writers; a Windows reader or indexer can
      // still transiently deny replacement. Recheck the lock and exact revision
      // before every attempt so a retry cannot publish over an external change.
      await renameWithTransientRetry(temporaryPath, this.filePath, {
        beforeAttempt: beforePublish,
      });
      published = true;
      await syncDirectory(this.directoryPath);
    } finally {
      await handle?.close().catch(() => undefined);
      if (!published) await unlink(temporaryPath).catch(() => undefined);
    }
  }

  private async assertWritableTarget(): Promise<void> {
    try {
      const metadata = await lstat(this.filePath);
      if (metadata.isSymbolicLink() || !metadata.isFile()) {
        throw new Error(`用户配置必须是普通文件，不能是符号链接: ${this.filePath}`);
      }
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) throw error;
    }
  }

  private async secureDirectory(): Promise<void> {
    await mkdir(this.directoryPath, { recursive: true, mode: DIRECTORY_MODE });
    const metadata = await lstat(this.directoryPath);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error(`PICO_HOME 必须是普通目录，不能是符号链接: ${this.directoryPath}`);
    }
    await chmod(this.directoryPath, DIRECTORY_MODE);
  }
}

export function parseUserConfig(value: unknown, configPath: string): PicoUserConfig {
  if (!isRecord(value)) throw configError(configPath, "root", "must be an object");
  if (value["version"] !== USER_CONFIG_VERSION) {
    throw configError(configPath, "version", `must equal ${USER_CONFIG_VERSION}`);
  }
  const defaults = parseDefaults(value["defaults"], configPath);
  return {
    version: USER_CONFIG_VERSION,
    ...(defaults !== undefined ? { defaults } : {}),
    providers: parseUserModelProviderConfigs(value["providers"], configPath),
    ...(value["subagents"] !== undefined
      ? { subagents: normalizePicoSubagentSettings(value["subagents"]) }
      : {}),
  };
}

function parseUserModelProviderConfigs(
  value: unknown,
  configPath: string,
): Record<string, UserModelProviderConfig> {
  const providers = parseModelProviderConfigs(value, configPath, "providers", {
    allowPlaintextApiKey: true,
  });
  if (!isRecord(value)) return providers;
  return Object.fromEntries(
    Object.entries(providers).map(([id, provider]) => {
      const rawProvider = value[id];
      if (provider.auth === "none" || !isRecord(rawProvider) || rawProvider["apiKey"] === undefined)
        return [id, provider];
      const apiKey = rawProvider["apiKey"];
      if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
        throw configError(configPath, `providers.${id}.apiKey`, "must be a non-empty string");
      }
      return [id, { ...provider, apiKey: apiKey.trim() }];
    }),
  );
}

function parseDefaults(value: unknown, configPath: string): PicoUserConfigDefaults | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw configError(configPath, "defaults", "must be an object");
  const modelRouteId = parseModelRouteId(
    value["modelRouteId"],
    configPath,
    "defaults.modelRouteId",
  );
  const rawMode = value["mode"];
  if (rawMode !== undefined) {
    throw configError(
      configPath,
      "defaults.mode",
      "is not supported; use collaborationMode and permissionMode",
    );
  }
  const collaborationMode = value["collaborationMode"];
  if (
    collaborationMode !== undefined &&
    collaborationMode !== "agent" &&
    collaborationMode !== "plan" &&
    collaborationMode !== "research"
  ) {
    throw configError(configPath, "defaults.collaborationMode", "must be agent, plan or research");
  }
  const permissionMode = value["permissionMode"];
  if (
    permissionMode !== undefined &&
    permissionMode !== "ask" &&
    permissionMode !== "auto" &&
    permissionMode !== "full-access"
  ) {
    throw configError(configPath, "defaults.permissionMode", "must be ask, auto, or full-access");
  }
  const orchestrationMode = value["orchestrationMode"];
  if (
    orchestrationMode !== undefined &&
    orchestrationMode !== "default" &&
    orchestrationMode !== "graph" &&
    orchestrationMode !== "swarm"
  ) {
    throw configError(configPath, "defaults.orchestrationMode", "must be default, graph, or swarm");
  }
  const thinkingEffort = value["thinkingEffort"];
  if (
    thinkingEffort !== undefined &&
    (typeof thinkingEffort !== "string" || thinkingEffort.trim().length === 0)
  ) {
    throw configError(configPath, "defaults.thinkingEffort", "must be a non-empty string");
  }
  const webSearch = parseUserWebSearch(value["webSearch"], configPath);
  const memory = parseUserMemory(value["memory"], configPath);
  return {
    ...(webSearch !== undefined ? { webSearch } : {}),
    ...(memory !== undefined ? { memory } : {}),
    ...(modelRouteId !== undefined ? { modelRouteId } : {}),
    ...(collaborationMode !== undefined ? { collaborationMode } : {}),
    ...(orchestrationMode !== undefined ? { orchestrationMode } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(typeof thinkingEffort === "string" ? { thinkingEffort: thinkingEffort.trim() } : {}),
  };
}

export function parseUserWebSearch(
  value: unknown,
  configPath: string,
): PicoUserConfigDefaults["webSearch"] {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => key !== "enabled" && key !== "source") ||
    typeof value["enabled"] !== "boolean" ||
    (value["source"] !== "model" && value["source"] !== "external")
  ) {
    throw configError(
      configPath,
      "defaults.webSearch",
      "must contain only enabled:boolean and source:model|external",
    );
  }
  return { enabled: value["enabled"], source: value["source"] };
}

const MEMORY_DEFAULT_KEYS = [
  "recallMode",
  "recallShadow",
  "autoRecallScope",
  "autoMaxItems",
  "autoMaxTokens",
  "recallTriggerPolicy",
  "recallTriggerNoHits",
  "recallTriggerMaxSkips",
  "recallDecayFactor",
] as const;
const MEMORY_DEFAULTS_ERROR =
  "must contain only recallMode:lexical|selector|hybrid, recallShadow:boolean, autoRecallScope:user_turn|model_turn, autoMaxItems:1..10, autoMaxTokens:320..1024, recallTriggerPolicy:always|adaptive, recallTriggerNoHits:1..20, recallTriggerMaxSkips:0..10 and recallDecayFactor:0.05..1";

export function parseUserMemory(
  value: unknown,
  configPath: string,
): PicoUserConfigDefaults["memory"] {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    Object.keys(value).some((key) => !(MEMORY_DEFAULT_KEYS as readonly string[]).includes(key))
  ) {
    throw configError(configPath, "defaults.memory", MEMORY_DEFAULTS_ERROR);
  }
  const recallMode = value["recallMode"];
  const recallTriggerPolicy = value["recallTriggerPolicy"];
  const recallShadow = value["recallShadow"];
  const autoRecallScope = value["autoRecallScope"];
  const autoMaxItems = value["autoMaxItems"];
  const autoMaxTokens = value["autoMaxTokens"];
  const recallTriggerNoHits = value["recallTriggerNoHits"];
  const recallTriggerMaxSkips = value["recallTriggerMaxSkips"];
  const recallDecayFactor = value["recallDecayFactor"];
  if (
    (recallMode !== undefined && !MEMORY_RECALL_MODES.includes(recallMode as MemoryRecallMode)) ||
    (recallTriggerPolicy !== undefined &&
      !MEMORY_RECALL_TRIGGER_POLICIES.includes(recallTriggerPolicy as MemoryRecallTriggerPolicy)) ||
    (recallShadow !== undefined && typeof recallShadow !== "boolean") ||
    (autoRecallScope !== undefined &&
      !MEMORY_AUTO_RECALL_SCOPES.includes(autoRecallScope as MemoryAutoRecallScope)) ||
    (autoMaxItems !== undefined &&
      (!Number.isSafeInteger(autoMaxItems) ||
        (autoMaxItems as number) < 1 ||
        (autoMaxItems as number) > 10)) ||
    (autoMaxTokens !== undefined &&
      (!Number.isSafeInteger(autoMaxTokens) ||
        (autoMaxTokens as number) < 320 ||
        (autoMaxTokens as number) > 1024)) ||
    (recallTriggerNoHits !== undefined &&
      (!Number.isSafeInteger(recallTriggerNoHits) ||
        (recallTriggerNoHits as number) < 1 ||
        (recallTriggerNoHits as number) > 20)) ||
    (recallTriggerMaxSkips !== undefined &&
      (!Number.isSafeInteger(recallTriggerMaxSkips) ||
        (recallTriggerMaxSkips as number) < 0 ||
        (recallTriggerMaxSkips as number) > 10)) ||
    (recallDecayFactor !== undefined &&
      (typeof recallDecayFactor !== "number" ||
        !Number.isFinite(recallDecayFactor) ||
        recallDecayFactor < 0.05 ||
        recallDecayFactor > 1))
  ) {
    throw configError(configPath, "defaults.memory", MEMORY_DEFAULTS_ERROR);
  }
  if (
    recallMode === undefined &&
    recallShadow === undefined &&
    autoRecallScope === undefined &&
    autoMaxItems === undefined &&
    autoMaxTokens === undefined &&
    recallTriggerPolicy === undefined &&
    recallTriggerNoHits === undefined &&
    recallTriggerMaxSkips === undefined &&
    recallDecayFactor === undefined
  ) {
    throw configError(configPath, "defaults.memory", MEMORY_DEFAULTS_ERROR);
  }
  return {
    ...(recallMode !== undefined ? { recallMode: recallMode as MemoryRecallMode } : {}),
    ...(recallShadow !== undefined ? { recallShadow } : {}),
    ...(autoRecallScope !== undefined
      ? { autoRecallScope: autoRecallScope as MemoryAutoRecallScope }
      : {}),
    ...(autoMaxItems !== undefined ? { autoMaxItems: autoMaxItems as number } : {}),
    ...(autoMaxTokens !== undefined ? { autoMaxTokens: autoMaxTokens as number } : {}),
    ...(recallTriggerPolicy !== undefined
      ? { recallTriggerPolicy: recallTriggerPolicy as MemoryRecallTriggerPolicy }
      : {}),
    ...(recallTriggerNoHits !== undefined
      ? { recallTriggerNoHits: recallTriggerNoHits as number }
      : {}),
    ...(recallTriggerMaxSkips !== undefined
      ? { recallTriggerMaxSkips: recallTriggerMaxSkips as number }
      : {}),
    ...(recallDecayFactor !== undefined ? { recallDecayFactor } : {}),
  };
}

function emptyUserConfig(): PicoUserConfig {
  return { version: USER_CONFIG_VERSION, providers: {} };
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseLockRecord(raw: string): UserConfigLockRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 4 ||
    value["version"] !== 1 ||
    typeof value["token"] !== "string" ||
    value["token"].length === 0 ||
    typeof value["pid"] !== "number" ||
    !Number.isSafeInteger(value["pid"]) ||
    value["pid"] <= 0 ||
    typeof value["acquiredAt"] !== "number" ||
    !Number.isFinite(value["acquiredAt"])
  ) {
    return undefined;
  }
  return {
    version: 1,
    token: value["token"],
    pid: value["pid"],
    acquiredAt: value["acquiredAt"],
  };
}

function matchesIdentity(
  snapshot: UserConfigLockSnapshot,
  identity: UserConfigLockIdentity,
  requireToken: boolean,
): boolean {
  return (
    snapshot.dev === identity.dev &&
    snapshot.ino === identity.ino &&
    (!requireToken || snapshot.record?.token === identity.token)
  );
}

function matchesSnapshot(
  actual: UserConfigLockSnapshot,
  expected: UserConfigLockSnapshot,
  requireToken: boolean,
): boolean {
  return (
    sameFile(actual, expected) &&
    actual.raw === expected.raw &&
    (!requireToken ||
      (expected.record !== undefined && actual.record?.token === expected.record.token))
  );
}

function sameFile(
  left: { readonly dev: number; readonly ino: number },
  right: { readonly dev: number; readonly ino: number },
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrnoCode(error, "ESRCH");
  }
}

function configError(configPath: string, field: string, detail: string): Error {
  return new Error(`${configPath}: ${field} ${detail}`);
}

function isTransientLockIo(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    TRANSIENT_LOCK_IO_CODES[String(error.code)] === true
  );
}

async function retryTransientLockIo<Result>(operation: () => Promise<Result>): Promise<Result> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientLockIo(error) || attempt >= TRANSIENT_LOCK_IO_ATTEMPTS - 1) throw error;
      await waitForDelay(5 * (attempt + 1));
    }
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}
