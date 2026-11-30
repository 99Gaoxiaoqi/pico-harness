import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, open, readFile, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export type JsonDecoder<T> = (value: unknown) => T;

export interface AtomicJsonWriteOptions {
  directoryMode?: number;
  fileMode?: number;
  durability?: "none" | "file" | "file-and-directory";
}

/** 策略层可注入的 commit 阶段；默认发布为瞬态重试 rename。 */
export interface AtomicCommitStrategy {
  /** 发布前最后一次策略校验（路径、前置条件、临时文件版本）；抛错视为未发布。 */
  beforeRename?: () => void | Promise<void>;
  /** 自定义发布策略（Windows DACL/备份替换）；默认 renameWithTransientRetry。 */
  publish?: (temporaryPath: string, targetPath: string) => Promise<void>;
  /** 发布成功后的目标校验/收尾；抛错不回滚已发布文件。 */
  afterRename?: (targetPath: string) => void | Promise<void>;
  /** 未发布且不保留现场时的清理；默认 unlink。 */
  discard?: (temporaryPath: string) => void | Promise<void>;
}

export interface AtomicFileWriteOptions extends AtomicJsonWriteOptions {
  /** false 时目录由策略层创建/授权；底层仍负责临时文件与目录 fsync。 */
  manageDirectory?: boolean;
  /** 发布前最后一次策略校验；此时临时文件已 fsync 且句柄已关闭。 */
  beforeRename?: (temporaryPath: string) => void | Promise<void>;
}

/** 发布策略抛出的现场状态；由 commitAtomicFile 决定是否清理临时文件。 */
export interface AtomicPublishFailure {
  readonly published?: boolean;
  readonly preserveTemporary?: boolean;
}

export interface QuarantinedJson {
  originalPath: string;
  quarantinePath: string;
  diagnosticPath: string;
}

interface AtomicWritePlan {
  readonly target: string;
  readonly directory: string;
  readonly directoryMode: number;
  readonly fileMode: number;
  readonly durability: NonNullable<AtomicJsonWriteOptions["durability"]>;
  readonly temporaryPath: string;
}

export async function readVersionedJson<T>(path: string, decoder: JsonDecoder<T>): Promise<T> {
  const raw = await readFile(path, "utf8");
  return decoder(JSON.parse(raw) as unknown);
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
  options: AtomicJsonWriteOptions = {},
): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

/**
 * 统一的原子 commit：临时文件 → fsync → rename → chmod → 目录 fsync。
 * 失败时清理临时文件；Windows 上 open/rename 的短暂占用按同一策略重试。
 */
export async function writeFileAtomic(
  path: string,
  content: string | Buffer,
  options: AtomicFileWriteOptions = {},
): Promise<void> {
  const plan = planAtomicWrite(path, options);
  if (options.manageDirectory !== false) {
    await mkdir(plan.directory, { recursive: true, mode: plan.directoryMode });
    await chmod(plan.directory, plan.directoryMode);
  }

  let handle: FileHandle | undefined;
  try {
    handle = await openWithTransientRetry(() => open(plan.temporaryPath, "wx", plan.fileMode));
    await handle.writeFile(content);
    if (plan.durability !== "none") await handle.sync();
    await handle.close();
    handle = undefined;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await unlink(plan.temporaryPath).catch(() => undefined);
    throw error;
  }

  const beforeRename = options.beforeRename;
  await commitAtomicFile(plan.temporaryPath, plan.target, {
    ...(beforeRename ? { beforeRename: () => beforeRename(plan.temporaryPath) } : {}),
    afterRename: async (target) => {
      await chmod(target, plan.fileMode);
      if (plan.durability === "file-and-directory") await syncDirectory(plan.directory);
    },
  });
}

/**
 * 统一发布阶段：策略层准备好临时文件后只调用一次本函数。
 * 默认 rename；可注入 Windows DACL/备份替换与身份校验清理。
 */
export async function commitAtomicFile(
  temporaryPath: string,
  targetPath: string,
  strategy: AtomicCommitStrategy = {},
): Promise<void> {
  let published = false;
  let preserveTemporary = false;
  try {
    await strategy.beforeRename?.();
    await (strategy.publish ?? renameWithTransientRetry)(temporaryPath, targetPath);
    published = true;
    await strategy.afterRename?.(targetPath);
  } catch (error) {
    if (isAtomicPublishFailure(error)) {
      published = error.published ?? false;
      preserveTemporary = error.preserveTemporary ?? false;
    }
    throw error;
  } finally {
    if (!published && !preserveTemporary) {
      if (strategy.discard) {
        try {
          await strategy.discard(temporaryPath);
        } catch {
          // 清理策略失败不覆盖发布阶段的原始错误。
        }
      } else {
        await unlink(temporaryPath).catch(() => undefined);
      }
    }
  }
}

function isAtomicPublishFailure(error: unknown): error is AtomicPublishFailure {
  return (
    typeof error === "object" &&
    error !== null &&
    ("published" in error || "preserveTemporary" in error)
  );
}

export function writeJsonAtomicSync(
  path: string,
  value: unknown,
  options: AtomicJsonWriteOptions = {},
): void {
  writeFileAtomicSync(path, `${JSON.stringify(value, null, 2)}\n`, options);
}

/** `writeFileAtomic` 的同步兄弟：同一临时名、重试、清理、fsync 与 mode 语义。 */
export function writeFileAtomicSync(
  path: string,
  content: string | Buffer,
  options: AtomicJsonWriteOptions = {},
): void {
  const plan = planAtomicWrite(path, options);
  mkdirSync(plan.directory, { recursive: true, mode: plan.directoryMode });
  chmodSync(plan.directory, plan.directoryMode);

  let descriptor: number | undefined;
  let published = false;
  try {
    descriptor = openSyncWithTransientRetry(plan.temporaryPath, plan.fileMode);
    writeFileSync(descriptor, content);
    if (plan.durability !== "none") fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;

    renameSyncWithTransientRetry(plan.temporaryPath, plan.target);
    published = true;
    chmodSync(plan.target, plan.fileMode);
    if (plan.durability === "file-and-directory") syncDirectorySync(plan.directory);
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // handle 已被上面的路径关闭；清理阶段不覆盖原始错误。
      }
    }
    if (!published) removeTemporaryFileSync(plan.temporaryPath);
  }
}

export async function quarantineCorruptJson(
  path: string,
  diagnostic: Record<string, unknown>,
): Promise<QuarantinedJson> {
  const suffix = `${Date.now()}.${randomUUID()}`;
  const quarantinePath = `${path}.corrupt.${suffix}`;
  const diagnosticPath = `${quarantinePath}.diagnostic.json`;
  await rename(path, quarantinePath);
  try {
    await writeJsonAtomic(diagnosticPath, {
      schemaVersion: 1,
      originalPath: path,
      quarantinePath,
      quarantinedAt: new Date().toISOString(),
      ...diagnostic,
    });
  } catch (error) {
    await rename(quarantinePath, path).catch(() => undefined);
    throw error;
  }
  return { originalPath: path, quarantinePath, diagnosticPath };
}

function planAtomicWrite(path: string, options: AtomicJsonWriteOptions): AtomicWritePlan {
  const target = resolve(path);
  const directory = dirname(target);
  return {
    target,
    directory,
    directoryMode: options.directoryMode ?? 0o700,
    fileMode: options.fileMode ?? 0o600,
    durability: options.durability ?? "file-and-directory",
    temporaryPath: join(
      directory,
      `.${basename(target)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
    ),
  };
}

export async function syncDirectory(directory: string): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch (error) {
    if (!isUnsupportedDirectorySync(error)) throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * 目录 fsync 在部分文件系统（Windows NTFS、网络盘、容器挂载）上不被支持。
 * 这些 errno 视为 best-effort 跳过，其余错误照常抛出。
 */
function syncDirectorySync(directory: string): void {
  const descriptor = openSync(directory, "r");
  try {
    fsyncSync(descriptor);
  } catch (error) {
    if (!isUnsupportedDirectorySync(error)) throw error;
  } finally {
    closeSync(descriptor);
  }
}

export function isUnsupportedDirectorySync(error: unknown): boolean {
  if (!isNodeError(error)) return false;
  return UNSUPPORTED_DIRECTORY_SYNC_CODES.has(error.code ?? "");
}

const UNSUPPORTED_DIRECTORY_SYNC_CODES = new Set([
  "EACCES",
  "EINVAL",
  "EISDIR",
  "ENOTSUP",
  "EPERM",
]);

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}

/** Windows 上原子 rename/open 的短暂占用重试；失败不能静默跳过。 */
const TRANSIENT_FS_ERRORS = new Set(["EPERM", "EACCES", "EBUSY", "ENOENT"]);
const TRANSIENT_FS_RETRY_LIMIT = 5;
const TRANSIENT_FS_BASE_DELAY_MS = 50;
const SYNC_RETRY_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function isTransientFsError(error: unknown): boolean {
  if (!isNodeError(error)) return false;
  return TRANSIENT_FS_ERRORS.has(error.code ?? "");
}

async function openWithTransientRetry<T>(openFn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < TRANSIENT_FS_RETRY_LIMIT; attempt += 1) {
    try {
      return await openFn();
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error) || attempt === TRANSIENT_FS_RETRY_LIMIT - 1) break;
      await delay(TRANSIENT_FS_BASE_DELAY_MS * (attempt + 1));
    }
  }
  throw lastError;
}

function openSyncWithTransientRetry(path: string, mode: number): number {
  let lastError: unknown;
  for (let attempt = 0; attempt < TRANSIENT_FS_RETRY_LIMIT; attempt += 1) {
    try {
      return openSync(path, "wx", mode);
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error) || attempt === TRANSIENT_FS_RETRY_LIMIT - 1) break;
      sleepSync(TRANSIENT_FS_BASE_DELAY_MS * (attempt + 1));
    }
  }
  throw lastError;
}

export interface TransientRenameOptions {
  /** 每次 rename 尝试前的校验（如锁与 revision 复检）；抛错即终止，不重试。 */
  beforeAttempt?: () => void | Promise<void>;
}

export async function renameWithTransientRetry(
  src: string,
  dest: string,
  options: TransientRenameOptions = {},
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < TRANSIENT_FS_RETRY_LIMIT; attempt += 1) {
    await options.beforeAttempt?.();
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error) || attempt === TRANSIENT_FS_RETRY_LIMIT - 1) break;
      await delay(TRANSIENT_FS_BASE_DELAY_MS * (attempt + 1));
    }
  }
  throw lastError;
}

function renameSyncWithTransientRetry(src: string, dest: string): void {
  let lastError: unknown;
  for (let attempt = 0; attempt < TRANSIENT_FS_RETRY_LIMIT; attempt += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (error) {
      lastError = error;
      if (!isTransientFsError(error) || attempt === TRANSIENT_FS_RETRY_LIMIT - 1) break;
      sleepSync(TRANSIENT_FS_BASE_DELAY_MS * (attempt + 1));
    }
  }
  throw lastError;
}

function removeTemporaryFileSync(path: string): void {
  // 清理失败不覆盖原始错误；唯一临时名保证残留文件不会污染下一次发布。
  try {
    unlinkSync(path);
  } catch {
    // best-effort cleanup
  }
}

/** 同步阻塞等待，只用于 sync commit 的 Windows 重试。 */
function sleepSync(milliseconds: number): void {
  Atomics.wait(SYNC_RETRY_BUFFER, 0, 0, milliseconds);
}
