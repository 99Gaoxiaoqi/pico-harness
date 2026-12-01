import { createHash, randomUUID } from "node:crypto";
import { parsePicoEnv } from "@pico/core/env";
import { errorMessage } from "@pico/core/errors";
import {
  copyFile,
  mkdir,
  stat,
  lstat,
  chmod,
  unlink,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  open,
  symlink,
} from "node:fs/promises";
import { join, dirname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { resolvePicoHome } from "@pico/storage/pico-paths";
import { FileHistoryBlobStore, type FileHistoryBlobRef } from "@pico/storage";
import {
  deleteFileHistoryManifestRow,
  insertFileHistoryManifestRowIfAbsent,
  type FileHistoryManifestRow,
  readFileHistoryManifestRow,
  writeFileHistoryManifestRow,
} from "@pico/storage/sqlite/file-history-manifest-store";
import { withFileHistoryMutationLease } from "@pico/storage";
import {
  addFileChangeJournalWarning,
  beginFileChangeJournal,
  copyFileWithCloneFallback,
  discardFileChangeJournal,
  fileChangeJournalWarnings,
  fileChangeJournalCoversPath,
  fileMatchesPreimage,
  inspectFileChangeJournal,
  type FileChangeJournal,
  type FileChangePreimage,
} from "./file-change-journal.js";

const MAX_SNAPSHOTS = 100;
const FILE_HISTORY_MANIFEST_VERSION = 2 as const;

/**
 * File History 的持久化落点(票 08):
 * - `baseDir`(PICO_HOME/file-history):blob CAS 与 legacy 备份文件,目录结构不变;
 * - `storageRoot`(workspace 存储根):manifest v2 拆行进 pico.sqlite 的
 *   file_history/file_history_snapshots(方案 a:sessionId 全局唯一且归属单一
 *   workspace,行与会话事实同库同生死)。
 */
export interface FileHistoryIo {
  readonly baseDir: string;
  readonly storageRoot: string;
}

export function fileHistoryDefaultBaseDir(): string {
  return resolve(
    parsePicoEnv(process.env).PICO_FILE_HISTORY_DIR ?? join(resolvePicoHome(), "file-history"),
  );
}

export type FileHistoryStorageStatus = "healthy" | "degraded";

export class FileHistoryDegradedError extends Error {
  constructor(
    message: string,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "FileHistoryDegradedError";
  }
}

export class FileHistoryCloneConflictError extends Error {
  constructor(
    readonly sourceSessionId: string,
    readonly targetSessionId: string,
    message: string,
  ) {
    super(message);
    this.name = "FileHistoryCloneConflictError";
  }
}

export interface FileHistoryCloneResult {
  sourceSessionId: string;
  targetSessionId: string;
  sourceManifestPath?: string;
  targetManifestPath?: string;
  created: boolean;
  blobCount: number;
}

export interface FileHistoryBackup {
  backupFileName: string | null;
  /** v2 manifest 的权威内容引用；backupFileName 只在本次进程物化 CAS 前使用。 */
  blobRef?: FileHistoryBlobRef;
  version: number;
  backupTime: Date;
  originMtimeMs?: number;
  originSize?: number;
  originMode?: number;
}

export interface FileHistorySnapshot {
  messageId: string;
  /** 对应顶层用户消息的 canonical durable Session event。 */
  sourceMessageEventId: string;
  /** 建立 rewind point 前的 durable Session seq。 */
  beforeSessionSeq: number;
  /** 顶层用户消息进入模型历史前的消息下标。 */
  messageIndex: number;
  /** 顶层用户消息的原始可见文本。 */
  userPrompt: string;
  trackedFileBackups: Map<string, FileHistoryBackup>;
  timestamp: Date;
  /** 该用户消息进入 TUI transcript 前的条目下标。 */
  transcriptIndex?: number;
  /** 该用户消息发送时的协作轴。 */
  collaborationMode?: "agent" | "plan" | "research";
  /** 该用户消息发送时的权限轴。 */
  permissionMode?: "ask" | "auto" | "full-access";
  /** 本条用户消息执行期间实际触碰过的文件。 */
  editedFilePaths: Set<string>;
  /** 本条消息的文件事务未完整覆盖工作区时的可见警告。 */
  journalWarnings?: string[];
}

export interface FileHistoryState {
  snapshots: FileHistorySnapshot[];
  trackedFiles: Set<string>;
  snapshotSequence: number;
  /** 当前 Run 绑定的 canonical 用户消息 rewind point。 */
  currentMessageId?: string | undefined;
  fileVersions: Map<string, number>;
  /** manifest v2 修订号，每次耐久写递增。 */
  revision: number;
  storageStatus: FileHistoryStorageStatus;
  storageError?: string | undefined;
  /** rootId -> 已信任绝对根目录；接线层可注册 workspace/additional roots。 */
  roots: Map<string, string>;
}

export type FileHistoryDiffFileStatus = "modified" | "created" | "deleted";

export interface FileHistoryDiffFileStat {
  filePath: string;
  status: FileHistoryDiffFileStatus;
  addedLines: number;
  removedLines: number;
}

export interface FileHistoryDiffStat {
  messageId: string;
  changedFileCount: number;
  addedLines: number;
  removedLines: number;
  files: FileHistoryDiffFileStat[];
  /** true 表示本轮存在无法完整捕获的文件范围。 */
  incomplete?: boolean;
  warnings?: string[];
}

export interface FileHistoryFilePatch extends FileHistoryDiffFileStat {
  patch: string;
  /** 预览时当前文件状态的指纹，单文件恢复前必须重新校验。 */
  currentFingerprint: string;
}

export interface FileHistoryChanges extends Omit<FileHistoryDiffStat, "files"> {
  files: FileHistoryFilePatch[];
  /** 所有文件 patch 按路径排序后的完整文本。 */
  patch: string;
}

export interface FileHistoryRestoreFileResult {
  messageId: string;
  filePath: string;
  status: FileHistoryDiffFileStatus;
  restored: true;
}

/** Engine 层只持有不透明句柄，捕获/扫描细节留在 file-change-journal。 */
export type FileHistoryJournal = FileChangeJournal;

export interface FileHistoryJournalCommitResult {
  incomplete: boolean;
  warnings: string[];
  /** 事务前后实际状态不同的路径，用于 FileChanged 生命周期。 */
  changedPaths: string[];
}

export function createFileHistoryState(): FileHistoryState {
  return {
    snapshots: [],
    trackedFiles: new Set(),
    snapshotSequence: 0,
    currentMessageId: undefined,
    fileVersions: new Map(),
    revision: 0,
    storageStatus: "healthy",
    roots: new Map(),
  };
}

export function fileHistoryRegisterRoot(
  state: FileHistoryState,
  rootId: string,
  absolutePath: string,
): void {
  if (!/^[A-Za-z0-9._-]+$/u.test(rootId)) throw new Error(`File History rootId 无效: ${rootId}`);
  if (!isAbsolute(absolutePath))
    throw new Error(`File History root 必须是绝对路径: ${absolutePath}`);
  const normalized = resolve(absolutePath);
  const previous = state.roots.get(rootId);
  if (previous && previous !== normalized) throw new Error(`File History rootId 重复: ${rootId}`);
  state.roots.set(rootId, normalized);
}

export function getBackupFileName(filePath: string, version: number): string {
  const hash = createHash("sha256").update(filePath).digest("hex").slice(0, 16);
  return `${hash}@v${version}`;
}

/**
 * 把 sessionId 转为跨平台安全的目录名。
 * 用 sha256 hash 避免 Windows 冒号/特殊字符问题,定长,与 getBackupFileName 风格一致。
 */
function getSessionDirName(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
}

export function resolveBackupPath(
  sessionId: string,
  backupFileName: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
): string {
  return join(baseDir, getSessionDirName(sessionId), backupFileName);
}

/**
 * 在工具批次开始前创建写前镜像。COPYFILE_FICLONE 在支持的文件系统上使用
 * copy-on-write，其他文件系统自动回退为普通 copy。镜像位于工作区外，
 * 不会被后续 formatter/script 一起改写。
 */
export async function fileHistoryBeginJournal(
  roots: readonly string[],
  sessionId: string,
  signal?: AbortSignal,
  baseDir: string = fileHistoryDefaultBaseDir(),
): Promise<FileHistoryJournal> {
  const stagingDir = join(baseDir, getSessionDirName(sessionId), ".transactions", randomUUID());
  return beginFileChangeJournal(roots, stagingDir, signal);
}

/** 显式标记事务无法覆盖的副作用（如 background bash）。 */
export function fileHistoryAddJournalWarning(journal: FileHistoryJournal, warning: string): void {
  addFileChangeJournalWarning(journal, warning);
}

/** 当前活动事务已覆盖的精确路径无需再以中途状态创建备份。 */
export function fileHistoryJournalCoversPath(
  journal: FileHistoryJournal,
  filePath: string,
): boolean {
  return fileChangeJournalCoversPath(journal, filePath);
}

export async function createBackup(
  filePath: string,
  version: number,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
): Promise<string> {
  const backupFileName = getBackupFileName(filePath, version);
  const backupPath = resolveBackupPath(sessionId, backupFileName, baseDir);
  const srcStat = await stat(filePath);

  try {
    await copyFile(filePath, backupPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw err;
    await mkdir(join(baseDir, getSessionDirName(sessionId)), { recursive: true });
    await copyFile(filePath, backupPath);
  }

  await chmod(backupPath, srcStat.mode & 0o777);
  return backupFileName;
}

export async function restoreBackup(
  filePath: string,
  backupFileName: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
  beforeCommit?: () => Promise<void>,
): Promise<void> {
  const backupPath = resolveBackupPath(sessionId, backupFileName, baseDir);
  const backupStat = await stat(backupPath);
  const temporaryPath = join(dirname(filePath), `.pico-restore-${randomUUID()}.tmp`);
  await mkdir(dirname(filePath), { recursive: true });
  let committed = false;
  try {
    await copyFile(backupPath, temporaryPath);
    await chmod(temporaryPath, backupStat.mode & 0o777);
    await beforeCommit?.();
    // 同目录临时文件 + rename 替换目录项，不会截断目标 hard link 的共享 inode，
    // 也不会跟随 symlink 写到授权根之外。
    await rename(temporaryPath, filePath);
    committed = true;
  } finally {
    if (!committed) await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function restoreBlobBackup(
  filePath: string,
  ref: FileHistoryBlobRef,
  mode: number | undefined,
  baseDir: string,
  beforeCommit?: () => Promise<void>,
): Promise<void> {
  const bytes = await new FileHistoryBlobStore({ baseDir }).read(ref);
  const temporaryPath = join(dirname(filePath), `.pico-restore-${randomUUID()}.tmp`);
  await mkdir(dirname(filePath), { recursive: true });
  let committed = false;
  try {
    const handle = await open(temporaryPath, "wx", mode ?? 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (mode !== undefined) await chmod(temporaryPath, mode);
    await beforeCommit?.();
    await rename(temporaryPath, filePath);
    committed = true;
  } finally {
    if (!committed) await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function restoreFileHistoryBackup(
  filePath: string,
  backup: FileHistoryBackup,
  sessionId: string,
  baseDir: string,
  beforeCommit?: () => Promise<void>,
): Promise<void> {
  if (backup.blobRef) {
    await restoreBlobBackup(filePath, backup.blobRef, backup.originMode, baseDir, beforeCommit);
    return;
  }
  if (backup.backupFileName === null) {
    throw new Error(`FileHistory: ${filePath} 的缺失状态不能作为文件恢复`);
  }
  await restoreBackup(filePath, backup.backupFileName, sessionId, baseDir, beforeCommit);
}

export async function fileHistoryTrackEdit(
  state: FileHistoryState,
  filePath: string,
  messageId: string,
  sessionId: string,
  io: FileHistoryIo,
): Promise<void> {
  const rewindPoint = requireCanonicalRewindPoint(state, messageId);
  if (rewindPoint.editedFilePaths.has(filePath)) return;

  // 用户级 rewind point 在 prompt 进入模型前已捕获所有已跟踪文件。
  // 首次出现的新路径仍需在写前补一份备份，然后把它追加入该点。
  if (!rewindPoint.trackedFileBackups.has(filePath)) {
    const version = (state.fileVersions.get(filePath) ?? 0) + 1;
    let backup: FileHistoryBackup;
    try {
      const srcStat = await stat(filePath);
      const backupFileName = await createBackup(filePath, version, sessionId, io.baseDir);
      backup = {
        backupFileName,
        version,
        backupTime: new Date(),
        originMtimeMs: srcStat.mtimeMs,
        originSize: srcStat.size,
        originMode: srcStat.mode & 0o777,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw err;
      backup = { backupFileName: null, version, backupTime: new Date() };
    }
    state.fileVersions.set(filePath, version);
    rewindPoint.trackedFileBackups.set(filePath, backup);
  }

  state.trackedFiles.add(filePath);
  rewindPoint.editedFilePaths.add(filePath);
  await saveFileHistoryState(state, sessionId, io);
}

/**
 * 工具批次结束后提交事务：只将真正发生变化的路径写入 rewind point。
 * 被覆盖/删除的文件使用事务开始时的 staged preimage，新建文件则记为 null。
 */
export async function fileHistoryCommitJournal(
  state: FileHistoryState,
  journal: FileHistoryJournal,
  messageId: string,
  sessionId: string,
  io: FileHistoryIo,
): Promise<FileHistoryJournalCommitResult> {
  requireCanonicalRewindPoint(state, messageId);
  let changed = false;
  const changedPaths = new Set<string>();
  try {
    const current = await inspectFileChangeJournal(journal);
    const changedPreimages: Array<[string, FileChangePreimage]> = [];

    for (const [filePath, preimage] of journal.preimages) {
      const currentMetadata = current.files.get(filePath);
      if (!currentMetadata || current.excludedPaths.has(filePath)) {
        changedPreimages.push([filePath, preimage]);
        continue;
      }
      if (preimage.size !== currentMetadata.size || preimage.mode !== currentMetadata.mode) {
        changedPreimages.push([filePath, preimage]);
        continue;
      }
      try {
        if (!(await fileMatchesPreimage(filePath, preimage))) {
          changedPreimages.push([filePath, preimage]);
        }
      } catch (error) {
        addFileChangeJournalWarning(
          journal,
          `无法核对工具执行后内容 ${filePath}: ${errorMessage(error)}`,
        );
      }
    }

    for (const [filePath, baseline] of journal.baseline.files) {
      if (journal.preimages.has(filePath)) continue;
      const after = current.files.get(filePath);
      if (
        !after ||
        current.excludedPaths.has(filePath) ||
        baseline.size !== after.size ||
        baseline.mode !== after.mode ||
        baseline.mtimeMs !== after.mtimeMs
      ) {
        addFileChangeJournalWarning(
          journal,
          `未捕获写前内容的文件已变化，无法安全 rewind: ${filePath}`,
        );
      }
    }

    for (const [filePath] of current.files) {
      if (
        journal.baseline.files.has(filePath) ||
        journal.baseline.excludedPaths.has(filePath) ||
        !journal.baseline.complete ||
        !current.complete
      ) {
        continue;
      }
      try {
        changedPaths.add(filePath);
        if (
          await recordJournalChange(state, filePath, undefined, messageId, sessionId, io.baseDir)
        ) {
          changed = true;
        }
      } catch (error) {
        addFileChangeJournalWarning(
          journal,
          `无法记录新建文件 ${filePath}: ${errorMessage(error)}`,
        );
      }
    }

    for (const [filePath, preimage] of changedPreimages) {
      try {
        changedPaths.add(filePath);
        if (
          await recordJournalChange(state, filePath, preimage, messageId, sessionId, io.baseDir)
        ) {
          changed = true;
        }
      } catch (error) {
        addFileChangeJournalWarning(
          journal,
          `无法提交写前备份 ${filePath}: ${errorMessage(error)}`,
        );
      }
    }

    const warnings = fileChangeJournalWarnings(journal);
    attachJournalWarnings(state, messageId, warnings);
    if (changed || warnings.length > 0) {
      await saveFileHistoryState(state, sessionId, io);
    }
    return {
      incomplete: warnings.length > 0,
      warnings,
      changedPaths: [...changedPaths].sort(),
    };
  } finally {
    await discardFileChangeJournal(journal);
  }
}

async function recordJournalChange(
  state: FileHistoryState,
  filePath: string,
  preimage: FileChangePreimage | undefined,
  messageId: string,
  sessionId: string,
  baseDir: string,
): Promise<boolean> {
  const rewindPoint = requireCanonicalRewindPoint(state, messageId);
  if (rewindPoint.editedFilePaths.has(filePath)) return false;
  const existing = rewindPoint.trackedFileBackups.get(filePath);
  if (!(await backupMatchesPreimage(existing, preimage, sessionId, baseDir))) {
    const backup = await journalBackup(filePath, preimage, state, sessionId, baseDir);
    rewindPoint.trackedFileBackups.set(filePath, backup);
  }
  state.trackedFiles.add(filePath);
  rewindPoint.editedFilePaths.add(filePath);
  return true;
}

async function backupMatchesPreimage(
  backup: FileHistoryBackup | undefined,
  preimage: FileChangePreimage | undefined,
  sessionId: string,
  baseDir: string,
): Promise<boolean> {
  if (!backup) return false;
  if (!preimage) return backup.backupFileName === null;
  if (backup.backupFileName === null || backup.originMode !== preimage.mode) return false;
  try {
    return await fileMatchesPreimage(
      resolveBackupPath(sessionId, backup.backupFileName, baseDir),
      preimage,
    );
  } catch {
    return false;
  }
}

async function journalBackup(
  filePath: string,
  preimage: FileChangePreimage | undefined,
  state: FileHistoryState,
  sessionId: string,
  baseDir: string,
): Promise<FileHistoryBackup> {
  const version = (state.fileVersions.get(filePath) ?? 0) + 1;
  state.fileVersions.set(filePath, version);
  if (!preimage) {
    return { backupFileName: null, version, backupTime: new Date() };
  }

  const backupFileName = getBackupFileName(filePath, version);
  const backupPath = resolveBackupPath(sessionId, backupFileName, baseDir);
  await mkdir(dirname(backupPath), { recursive: true });
  await copyFileWithCloneFallback(preimage.stagedPath, backupPath);
  await chmod(backupPath, preimage.mode);
  return {
    backupFileName,
    version,
    backupTime: new Date(),
    originMtimeMs: preimage.mtimeMs,
    originSize: preimage.size,
    originMode: preimage.mode,
  };
}

function attachJournalWarnings(
  state: FileHistoryState,
  messageId: string,
  warnings: readonly string[],
): void {
  if (warnings.length === 0) return;
  const rewindPoint = requireCanonicalRewindPoint(state, messageId);
  rewindPoint.journalWarnings = [...new Set([...(rewindPoint.journalWarnings ?? []), ...warnings])];
}

function requireCanonicalRewindPoint(
  state: FileHistoryState,
  messageId: string,
): FileHistorySnapshot {
  const rewindPoint = state.snapshots.findLast((snapshot) => snapshot.messageId === messageId);
  if (!rewindPoint) {
    throw new Error(`FileHistory: 找不到 canonical user rewind point ${messageId}`);
  }
  return rewindPoint;
}

function findLastBackup(state: FileHistoryState, filePath: string): FileHistoryBackup | undefined {
  for (let i = state.snapshots.length - 1; i >= 0; i--) {
    const b = state.snapshots[i]!.trackedFileBackups.get(filePath);
    if (b) return b;
  }
  return undefined;
}

function findFirstBackup(state: FileHistoryState, filePath: string): FileHistoryBackup | undefined {
  for (const snapshot of state.snapshots) {
    const backup = snapshot.trackedFileBackups.get(filePath);
    if (backup) return backup;
  }
  return undefined;
}

async function cleanupExclusiveBackups(
  state: FileHistoryState,
  removed: FileHistorySnapshot,
  sessionId: string,
  baseDir: string,
): Promise<void> {
  for (const backup of removed.trackedFileBackups.values()) {
    if (!backup.backupFileName) continue;
    let shared = false;
    for (const snap of state.snapshots) {
      for (const b of snap.trackedFileBackups.values()) {
        if (b.backupFileName === backup.backupFileName) {
          shared = true;
          break;
        }
      }
      if (shared) break;
    }
    if (!shared) {
      const p = resolveBackupPath(sessionId, backup.backupFileName, baseDir);
      try {
        await unlink(p);
      } catch {
        // Best-effort cleanup:backup 可能已被其他清理路径删除。
      }
    }
  }
}

/**
 * 在顶层用户消息进入模型前建立唯一的 File History v2 rewind point。
 * sourceMessageEventId 由 Session 在提交前确定，因而首次落盘就具备完整用户边界；
 * 内部 ReAct turn 不再生成另一类快照。
 */
export async function fileHistoryBeginRewindPoint(
  state: FileHistoryState,
  input: {
    messageId: string;
    sourceMessageEventId: string;
    beforeSessionSeq: number;
    messageIndex: number;
    userPrompt: string;
    transcriptIndex?: number;
    collaborationMode?: "agent" | "plan" | "research";
    permissionMode?: "ask" | "auto" | "full-access";
  },
  sessionId: string,
  io: FileHistoryIo,
): Promise<void> {
  assertCanonicalUserBoundary(input);
  if (state.snapshots.some((snapshot) => snapshot.messageId === input.messageId)) {
    throw new Error(`FileHistory: messageId=${input.messageId} 的 rewind point 已存在`);
  }
  const snapshot: FileHistorySnapshot = {
    messageId: input.messageId,
    sourceMessageEventId: input.sourceMessageEventId,
    beforeSessionSeq: input.beforeSessionSeq,
    messageIndex: input.messageIndex,
    userPrompt: input.userPrompt,
    trackedFileBackups: new Map(),
    timestamp: new Date(),
    editedFilePaths: new Set(),
    ...(input.transcriptIndex !== undefined ? { transcriptIndex: input.transcriptIndex } : {}),
    ...(input.collaborationMode !== undefined
      ? { collaborationMode: input.collaborationMode }
      : {}),
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
  };

  for (const filePath of state.trackedFiles) {
    const lastBackup = findLastBackup(state, filePath);
    let currentStat;
    try {
      currentStat = await stat(filePath);
    } catch {
      const version = (state.fileVersions.get(filePath) ?? 0) + 1;
      state.fileVersions.set(filePath, version);
      snapshot.trackedFileBackups.set(filePath, {
        backupFileName: null,
        version,
        backupTime: new Date(),
      });
      continue;
    }

    if (
      lastBackup &&
      lastBackup.originMtimeMs === currentStat.mtimeMs &&
      lastBackup.originSize === currentStat.size &&
      lastBackup.originMode === (currentStat.mode & 0o777)
    ) {
      snapshot.trackedFileBackups.set(filePath, lastBackup);
    } else {
      const version = (state.fileVersions.get(filePath) ?? 0) + 1;
      const backupFileName = await createBackup(filePath, version, sessionId, io.baseDir);
      state.fileVersions.set(filePath, version);
      snapshot.trackedFileBackups.set(filePath, {
        backupFileName,
        version,
        backupTime: new Date(),
        originMtimeMs: currentStat.mtimeMs,
        originSize: currentStat.size,
        originMode: currentStat.mode & 0o777,
      });
    }
  }

  state.snapshots.push(snapshot);
  state.snapshotSequence++;
  state.currentMessageId = input.messageId;

  if (state.snapshots.length > MAX_SNAPSHOTS) {
    const removed = state.snapshots.shift();
    if (removed) {
      await cleanupExclusiveBackups(state, removed, sessionId, io.baseDir);
    }
  }

  await saveFileHistoryState(state, sessionId, io);
}

function assertCanonicalUserBoundary(input: {
  messageId: string;
  sourceMessageEventId: string;
  beforeSessionSeq: number;
  messageIndex: number;
  userPrompt: string;
  transcriptIndex?: number;
}): void {
  if (!input.messageId) throw new Error("FileHistory: messageId 必须是非空字符串");
  if (input.sourceMessageEventId !== `user-message:${input.messageId}`) {
    throw new Error("FileHistory: sourceMessageEventId 与 canonical 用户消息事件不匹配");
  }
  if (!Number.isInteger(input.beforeSessionSeq) || input.beforeSessionSeq < 0) {
    throw new Error("FileHistory: beforeSessionSeq 必须是非负整数");
  }
  if (!Number.isInteger(input.messageIndex) || input.messageIndex < 0) {
    throw new Error("FileHistory: messageIndex 必须是非负整数");
  }
  if (!input.userPrompt) throw new Error("FileHistory: userPrompt 必须是非空字符串");
  if (
    input.transcriptIndex !== undefined &&
    (!Number.isInteger(input.transcriptIndex) || input.transcriptIndex < 0)
  ) {
    throw new Error("FileHistory: transcriptIndex 必须是非负整数");
  }
}

/**
 * durable receipt 只验证预先落盘的 canonical 用户边界，不再补写缺失 metadata。
 */
export function fileHistoryBindSourceEvent(
  state: FileHistoryState,
  input: { messageId: string; sourceMessageEventId: string; beforeSessionSeq: number },
): void {
  const snapshot = requireCanonicalRewindPoint(state, input.messageId);
  if (snapshot.sourceMessageEventId !== input.sourceMessageEventId) {
    throw new Error(`FileHistory: ${input.messageId} 已绑定另一个 Session event`);
  }
  if (snapshot.beforeSessionSeq !== input.beforeSessionSeq) {
    throw new Error(`FileHistory: ${input.messageId} 的 Session 边界不一致`);
  }
  state.currentMessageId = input.messageId;
}

/** 对话 fork 后只保留目标消息之前的活动 rewind points。 */
export async function fileHistoryDiscardFrom(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  io: FileHistoryIo,
): Promise<void> {
  const targetIndex = state.snapshots.findIndex((snapshot) => snapshot.messageId === messageId);
  if (targetIndex === -1) return;
  state.snapshots = state.snapshots.slice(0, targetIndex);
  state.currentMessageId = undefined;
  await saveFileHistoryState(state, sessionId, io);
}

export async function fileHistoryRewind(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
  options: { expectedCurrentFingerprints?: ReadonlyMap<string, string> } = {},
): Promise<void> {
  const transaction = await fileHistoryPrepareRewindTransaction(
    state,
    messageId,
    sessionId,
    baseDir,
    options,
  );
  await transaction.apply();
  transaction.commit();
}

export interface FileHistoryRewindTransactionHooks {
  /** 故障注入：单文件恢复前触发，用于验证多文件补偿。 */
  readonly beforeApplyFile?: (
    file: FileHistoryPreparedRewindFile,
    index: number,
  ) => void | Promise<void>;
  /** 故障注入：单文件原子恢复后触发，用于验证崩溃重放。 */
  readonly afterApplyFile?: (
    file: FileHistoryPreparedRewindFile,
    index: number,
  ) => void | Promise<void>;
}

export interface FileHistoryRewindTransaction {
  readonly prepared: FileHistoryPreparedRewind;
  apply(hooks?: FileHistoryRewindTransactionHooks): Promise<void>;
  rollback(): Promise<void>;
  commit(): void;
}

type FileHistoryRollbackState =
  | { readonly kind: "missing"; readonly fingerprint: string }
  | {
      readonly kind: "file";
      readonly bytes: Buffer;
      readonly mode: number;
      readonly fingerprint: string;
    }
  | {
      readonly kind: "symlink";
      readonly target: string;
      readonly mode: number;
      readonly fingerprint: string;
    };

const DURABLE_REWIND_PLAN_VERSION = 2 as const;

export type FileHistoryDurableFileState =
  | { readonly kind: "missing"; readonly fingerprint: string }
  | {
      readonly kind: "file";
      readonly contentsBase64: string;
      readonly mode: number;
      readonly fingerprint: string;
    }
  | {
      readonly kind: "symlink";
      readonly target: string;
      readonly mode: number;
      readonly fingerprint: string;
    };

export interface FileHistoryDurableRewindPlan {
  readonly schemaVersion: typeof DURABLE_REWIND_PLAN_VERSION;
  readonly messageId: string;
  readonly revision: number;
  /**
   * Source FileHistory authority frozen before the first workspace mutation.
   * `authoritySha256` binds the logical root identity to both its lexical and
   * resolved locations; the operation bundle manifest binds this whole plan.
   */
  readonly roots: readonly {
    readonly rootId: string;
    readonly absolutePath: string;
    readonly realPath: string;
    readonly authoritySha256: string;
  }[];
  readonly files: readonly {
    readonly location: PersistedFileLocationV2;
    /** Workspace state captured before rewind; durable compensation authority. */
    readonly original: FileHistoryDurableFileState;
    /** Exact checkpoint state; durable forward-recovery authority. */
    readonly rewound: FileHistoryDurableFileState;
  }[];
}

export class FileHistoryDurableRewindConflictError extends Error {
  constructor(
    readonly conflictingPaths: readonly string[],
    options?: ErrorOptions,
  ) {
    super(`FileHistory: durable rewind state conflicts: ${conflictingPaths.join(", ")}`, options);
    this.name = "FileHistoryDurableRewindConflictError";
  }
}

/**
 * 在工作区外部状态未变时冻结 rewind 输入与当前文件 preimage。
 * apply 的任意失败会自动补偿；调用方可在后续 Session 持久化失败时
 * 显式 rollback，只有全部持久化成功后才 commit。
 */
export async function fileHistoryPrepareRewindTransaction(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
  options: { expectedCurrentFingerprints?: ReadonlyMap<string, string> } = {},
): Promise<FileHistoryRewindTransaction> {
  const prepared = await fileHistoryPrepareRewind(state, messageId, sessionId, baseDir, options);
  const rollbackStates = new Map<string, FileHistoryRollbackState>();
  for (const file of prepared.files) {
    const current = await captureRewindRollbackState(file.filePath);
    if (current.fingerprint !== file.currentFingerprint) {
      throw new Error(`FileHistory: ${file.filePath} 在 rewind 预检后又发生变化`);
    }
    rollbackStates.set(file.filePath, current);
  }

  const appliedFingerprints = new Map<string, string>();
  let status: "prepared" | "applied" | "committed" | "rolled_back" = "prepared";

  const rollback = async (): Promise<void> => {
    if (status === "committed") throw new Error("FileHistory: 已提交的 rewind 不能回滚");
    if (status === "rolled_back" || appliedFingerprints.size === 0) {
      status = "rolled_back";
      return;
    }
    const conflicts: string[] = [];
    for (const [filePath, expectedFingerprint] of appliedFingerprints) {
      if ((await readCurrentFileState(filePath)).fingerprint !== expectedFingerprint) {
        conflicts.push(filePath);
      }
    }
    if (conflicts.length > 0) {
      throw new Error(`FileHistory: rewind 补偿前文件又发生变化: ${conflicts.join(", ")}`);
    }
    for (const file of [...prepared.files].reverse()) {
      if (!appliedFingerprints.has(file.filePath)) continue;
      await restoreRewindRollbackState(file.filePath, rollbackStates.get(file.filePath)!);
    }
    appliedFingerprints.clear();
    status = "rolled_back";
  };

  return {
    prepared,
    async apply(hooks = {}) {
      if (status === "applied") return;
      if (status !== "prepared") {
        throw new Error(`FileHistory: rewind 事务状态 ${status} 不能应用`);
      }
      await assertPreparedRewindFingerprints(prepared);
      try {
        for (const [index, file] of prepared.files.entries()) {
          await hooks.beforeApplyFile?.(file, index);
          if (file.backup.backupFileName === null) {
            await removeCreatedFileForRewind(file.filePath);
          } else {
            await restoreFileHistoryBackup(file.filePath, file.backup, sessionId, baseDir);
          }
          appliedFingerprints.set(
            file.filePath,
            (await readCurrentFileState(file.filePath)).fingerprint,
          );
        }
        status = "applied";
      } catch (error) {
        try {
          await rollback();
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "FileHistory: rewind 失败且工作区补偿未完成",
            { cause: rollbackError },
          );
        }
        throw error;
      }
    },
    rollback,
    commit() {
      if (status !== "applied") {
        throw new Error(`FileHistory: rewind 事务状态 ${status} 不能提交`);
      }
      status = "committed";
      appliedFingerprints.clear();
      rollbackStates.clear();
    },
  };
}

/**
 * Freeze both sides of a rewind before the first workspace mutation. The returned
 * JSON-safe plan is self-contained so a fork journal can replay or compensate it
 * after process death without re-reading the already changed workspace.
 */
export async function fileHistoryPrepareDurableRewindPlan(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
  options: { expectedCurrentFingerprints?: ReadonlyMap<string, string> } = {},
): Promise<FileHistoryDurableRewindPlan> {
  const prepared = await fileHistoryPrepareRewind(state, messageId, sessionId, baseDir, options);
  const roots = new Map<string, FileHistoryDurableRewindPlan["roots"][number]>();
  const files = [] as Array<FileHistoryDurableRewindPlan["files"][number]>;
  for (const file of prepared.files) {
    const authority = await resolveDurableRewindRootAuthority(state, file.filePath);
    roots.set(authority.root.rootId, authority.root);
    const original = serializeDurableFileState(await captureRewindRollbackState(file.filePath));
    if (original.fingerprint !== file.currentFingerprint) {
      throw new Error(`FileHistory: ${file.filePath} 在 durable rewind 冻结前又发生变化`);
    }
    files.push({
      location: authority.location,
      original,
      rewound: await materializeDurableRewoundState(file.backup, sessionId, baseDir),
    });
  }
  return {
    schemaVersion: DURABLE_REWIND_PLAN_VERSION,
    messageId,
    revision: prepared.revision,
    roots: [...roots.values()].toSorted((left, right) => left.rootId.localeCompare(right.rootId)),
    files,
  };
}

async function resolveDurableRewindRootAuthority(
  state: FileHistoryState,
  filePath: string,
): Promise<{
  root: FileHistoryDurableRewindPlan["roots"][number];
  location: PersistedFileLocationV2;
}> {
  const absoluteFilePath = resolve(filePath);
  const sourceRoot = [...state.roots.entries()]
    .map(([rootId, absolutePath]) => ({ rootId, absolutePath: resolve(absolutePath) }))
    .filter((candidate) => isPathWithinRoot(candidate.absolutePath, absoluteFilePath))
    .toSorted((left, right) => right.absolutePath.length - left.absolutePath.length)[0];
  if (!sourceRoot) {
    throw new Error(`FileHistory: durable rewind 路径未绑定已信任 root: ${filePath}`);
  }
  const root = {
    ...sourceRoot,
    realPath: resolve(await realpath(sourceRoot.absolutePath)),
    authoritySha256: "",
  } satisfies FileHistoryDurableRewindPlan["roots"][number];
  const authority = {
    ...root,
    authoritySha256: durableRewindRootAuthoritySha256(root),
  } satisfies FileHistoryDurableRewindPlan["roots"][number];
  const location = encodeFileLocation(absoluteFilePath, new Map([[authority.rootId, authority]]));
  await resolveDurableRewindFilePath(new Map([[authority.rootId, authority]]), location);
  return { root: authority, location };
}

function durableRewindRootAuthoritySha256(
  root: Pick<FileHistoryDurableRewindPlan["roots"][number], "rootId" | "absolutePath" | "realPath">,
): string {
  return createHash("sha256")
    .update(
      `pico-file-history-durable-rewind-root-v1\0${root.rootId}\0${resolve(root.absolutePath)}\0${resolve(root.realPath)}`,
    )
    .digest("hex");
}

async function resolveDurableRewindFilePath(
  roots: ReadonlyMap<string, FileHistoryDurableRewindPlan["roots"][number]>,
  location: PersistedFileLocationV2,
): Promise<string> {
  const root = roots.get(location.rootId);
  const fallbackPath = root
    ? resolve(root.absolutePath, ...location.relativePath.split("/"))
    : location.relativePath;
  if (!root || root.authoritySha256 !== durableRewindRootAuthoritySha256(root)) {
    throw new FileHistoryDurableRewindConflictError([fallbackPath]);
  }
  let currentRootRealPath: string;
  try {
    currentRootRealPath = resolve(await realpath(root.absolutePath));
  } catch (error) {
    throw new FileHistoryDurableRewindConflictError([fallbackPath], { cause: error });
  }
  if (currentRootRealPath !== root.realPath) {
    throw new FileHistoryDurableRewindConflictError([fallbackPath]);
  }
  const filePath = decodeFileLocation(location, new Map([[root.rootId, root.absolutePath]]));
  let ancestor = dirname(filePath);
  for (;;) {
    if (!isPathWithinOrEqual(root.absolutePath, ancestor)) {
      throw new FileHistoryDurableRewindConflictError([filePath]);
    }
    try {
      const metadata = await lstat(ancestor);
      if (!metadata.isDirectory() && !metadata.isSymbolicLink()) {
        throw new FileHistoryDurableRewindConflictError([filePath]);
      }
      const ancestorRealPath = resolve(await realpath(ancestor));
      if (!isPathWithinOrEqual(root.realPath, ancestorRealPath)) {
        throw new FileHistoryDurableRewindConflictError([filePath]);
      }
      break;
    } catch (error) {
      if (error instanceof FileHistoryDurableRewindConflictError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new FileHistoryDurableRewindConflictError([filePath], { cause: error });
      }
      if (ancestor === root.absolutePath) {
        throw new FileHistoryDurableRewindConflictError([filePath]);
      }
      ancestor = dirname(ancestor);
    }
  }
  return filePath;
}

export function parseFileHistoryDurableRewindPlan(value: unknown): FileHistoryDurableRewindPlan {
  const record = requireRecord(value, "durable rewind plan");
  assertOnlyKeys(
    record,
    ["schemaVersion", "messageId", "revision", "roots", "files"],
    "durable rewind plan",
  );
  if (record["schemaVersion"] !== DURABLE_REWIND_PLAN_VERSION) {
    throw new Error("Unsupported durable rewind plan schema");
  }
  const messageId = requireString(record["messageId"], "durable rewind plan.messageId");
  const revision = requireNonNegativeInteger(record["revision"], "durable rewind plan.revision");
  const roots = requireArray(record["roots"], "durable rewind plan.roots").map((item, index) => {
    const root = requireRecord(item, `durable rewind plan.roots[${index}]`);
    assertOnlyKeys(
      root,
      ["rootId", "absolutePath", "realPath", "authoritySha256"],
      `durable rewind plan.roots[${index}]`,
    );
    const parsed = {
      rootId: requireString(root["rootId"], `durable rewind plan.roots[${index}].rootId`),
      absolutePath: requireAbsolutePath(
        root["absolutePath"],
        `durable rewind plan.roots[${index}].absolutePath`,
      ),
      realPath: requireAbsolutePath(
        root["realPath"],
        `durable rewind plan.roots[${index}].realPath`,
      ),
      authoritySha256: requireSha256(
        root["authoritySha256"],
        `durable rewind plan.roots[${index}].authoritySha256`,
      ),
    } satisfies FileHistoryDurableRewindPlan["roots"][number];
    if (!/^[A-Za-z0-9._-]+$/u.test(parsed.rootId)) {
      throw new Error(`durable rewind plan.roots[${index}].rootId is invalid`);
    }
    if (parsed.authoritySha256 !== durableRewindRootAuthoritySha256(parsed)) {
      throw new Error(`durable rewind plan.roots[${index}] authority is invalid`);
    }
    return parsed;
  });
  if (new Set(roots.map((root) => root.rootId)).size !== roots.length) {
    throw new Error("durable rewind plan repeats a rootId");
  }
  const rootsById = new Map(roots.map((root) => [root.rootId, root]));
  const seen = new Set<string>();
  const files = requireArray(record["files"], "durable rewind plan.files").map((item, index) => {
    const file = requireRecord(item, `durable rewind plan.files[${index}]`);
    assertOnlyKeys(
      file,
      ["location", "original", "rewound"],
      `durable rewind plan.files[${index}]`,
    );
    const locationRecord = requireRecord(
      file["location"],
      `durable rewind plan.files[${index}].location`,
    );
    assertOnlyKeys(
      locationRecord,
      ["rootId", "relativePath"],
      `durable rewind plan.files[${index}].location`,
    );
    const location = {
      rootId: requireString(
        locationRecord["rootId"],
        `durable rewind plan.files[${index}].location.rootId`,
      ),
      relativePath: requireString(
        locationRecord["relativePath"],
        `durable rewind plan.files[${index}].location.relativePath`,
      ),
    } satisfies PersistedFileLocationV2;
    const root = rootsById.get(location.rootId);
    if (!root) throw new Error(`durable rewind plan references unknown root ${location.rootId}`);
    assertSafeRelativePath(location.relativePath);
    const filePath = decodeFileLocation(location, new Map([[root.rootId, root.absolutePath]]));
    if (seen.has(filePath)) throw new Error(`durable rewind plan repeats ${filePath}`);
    seen.add(filePath);
    return {
      location,
      original: parseDurableFileState(
        file["original"],
        `durable rewind plan.files[${index}].original`,
      ),
      rewound: parseDurableFileState(
        file["rewound"],
        `durable rewind plan.files[${index}].rewound`,
      ),
    };
  });
  return { schemaVersion: DURABLE_REWIND_PLAN_VERSION, messageId, revision, roots, files };
}

/** Idempotently converge every file from original-or-rewound to rewound. */
export async function fileHistoryApplyDurableRewindPlan(
  plan: FileHistoryDurableRewindPlan,
  hooks: FileHistoryRewindTransactionHooks = {},
): Promise<void> {
  const roots = new Map(plan.roots.map((root) => [root.rootId, root]));
  for (const [index, file] of plan.files.entries()) {
    const filePath = await resolveDurableRewindFilePath(roots, file.location);
    const current = await readCurrentFileState(filePath);
    if (current.fingerprint !== file.rewound.fingerprint) {
      if (current.fingerprint !== file.original.fingerprint) {
        throw new FileHistoryDurableRewindConflictError([filePath]);
      }
      await hooks.beforeApplyFile?.(
        {
          filePath,
          backup: durableStateAsSyntheticBackup(file.rewound),
          currentFingerprint: file.original.fingerprint,
        },
        index,
      );
      await resolveDurableRewindFilePath(roots, file.location);
      await restoreDurableFileState(filePath, file.rewound);
      await resolveDurableRewindFilePath(roots, file.location);
      if ((await readCurrentFileState(filePath)).fingerprint !== file.rewound.fingerprint) {
        throw new FileHistoryDurableRewindConflictError([filePath]);
      }
    }
    await hooks.afterApplyFile?.(
      {
        filePath,
        backup: durableStateAsSyntheticBackup(file.rewound),
        currentFingerprint: file.original.fingerprint,
      },
      index,
    );
  }
}

/** Idempotently compensate every file from rewound-or-original to original. */
export async function fileHistoryRollbackDurableRewindPlan(
  plan: FileHistoryDurableRewindPlan,
): Promise<void> {
  const roots = new Map(plan.roots.map((root) => [root.rootId, root]));
  for (const file of [...plan.files].reverse()) {
    const filePath = await resolveDurableRewindFilePath(roots, file.location);
    const current = await readCurrentFileState(filePath);
    if (current.fingerprint === file.original.fingerprint) continue;
    if (current.fingerprint !== file.rewound.fingerprint) {
      throw new FileHistoryDurableRewindConflictError([filePath]);
    }
    await resolveDurableRewindFilePath(roots, file.location);
    await restoreDurableFileState(filePath, file.original);
    await resolveDurableRewindFilePath(roots, file.location);
    if ((await readCurrentFileState(filePath)).fingerprint !== file.original.fingerprint) {
      throw new FileHistoryDurableRewindConflictError([filePath]);
    }
  }
}

export interface FileHistoryPreparedRewindFile {
  filePath: string;
  backup: FileHistoryBackup;
  currentFingerprint: string;
}

export interface FileHistoryPreparedRewind {
  messageId: string;
  revision: number;
  files: FileHistoryPreparedRewindFile[];
}

/**
 * 完整读取所有 CAS preimage 并捕获当前工作区指纹。
 * 该函数不修改工作区，可用于 operation journal 的 prepared 阶段。
 */
export async function fileHistoryPrepareRewind(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
  options: { expectedCurrentFingerprints?: ReadonlyMap<string, string> } = {},
): Promise<FileHistoryPreparedRewind> {
  const target = state.snapshots.find((snapshot) => snapshot.messageId === messageId);
  if (!target) throw new Error(`FileHistory: 找不到 messageId=${messageId} 的快照`);
  if (state.storageStatus === "degraded") {
    throw new FileHistoryDegradedError(state.storageError ?? "File History 处于只读降级状态");
  }

  const files: FileHistoryPreparedRewindFile[] = [];
  const filePaths = new Set([...state.trackedFiles, ...target.trackedFileBackups.keys()]);
  for (const filePath of [...filePaths].toSorted()) {
    const backup = target.trackedFileBackups.get(filePath) ?? findFirstBackup(state, filePath);
    if (!backup) continue;
    if (backup.backupFileName !== null) {
      if (backup.blobRef) {
        await new FileHistoryBlobStore({ baseDir }).read(backup.blobRef);
      } else {
        await readFile(resolveBackupPath(sessionId, backup.backupFileName, baseDir));
      }
    }
    const current = await readCurrentFileState(filePath);
    const expected = options.expectedCurrentFingerprints?.get(filePath);
    if (expected !== undefined && expected !== current.fingerprint) {
      throw new Error(`FileHistory: ${filePath} 在 rewind 预检前已发生外部变化`);
    }
    files.push({ filePath, backup, currentFingerprint: current.fingerprint });
  }
  return { messageId, revision: state.revision, files };
}

async function assertPreparedRewindFingerprints(
  prepared: FileHistoryPreparedRewind,
): Promise<void> {
  const conflicts: string[] = [];
  for (const file of prepared.files) {
    if ((await readCurrentFileState(file.filePath)).fingerprint !== file.currentFingerprint) {
      conflicts.push(file.filePath);
    }
  }
  if (conflicts.length > 0) {
    throw new Error(`FileHistory: rewind 预检后文件又发生变化: ${conflicts.join(", ")}`);
  }
}

async function removeCreatedFileForRewind(filePath: string): Promise<void> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() && !info.isSymbolicLink()) {
      throw new Error(`FileHistory: ${filePath} 当前不是普通文件，拒绝递归删除`);
    }
    await unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function captureRewindRollbackState(filePath: string): Promise<FileHistoryRollbackState> {
  try {
    const info = await lstat(filePath);
    if (info.isFile()) {
      const bytes = await readFile(filePath);
      const mode = info.mode & 0o777;
      return {
        kind: "file",
        bytes,
        mode,
        fingerprint: fileStateFingerprint("file", mode, bytes),
      };
    }
    if (info.isSymbolicLink()) {
      const target = await readlink(filePath);
      const mode = info.mode & 0o777;
      return {
        kind: "symlink",
        target,
        mode,
        fingerprint: fileStateFingerprint("symlink", mode, target),
      };
    }
    throw new Error(`FileHistory: ${filePath} 当前不是可补偿的普通文件或符号链接`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        kind: "missing",
        fingerprint: fileStateFingerprint("missing", undefined, ""),
      };
    }
    throw error;
  }
}

async function materializeDurableRewoundState(
  backup: FileHistoryBackup,
  sessionId: string,
  baseDir: string,
): Promise<FileHistoryDurableFileState> {
  if (backup.backupFileName === null) {
    return {
      kind: "missing",
      fingerprint: fileStateFingerprint("missing", undefined, ""),
    };
  }
  let bytes: Buffer;
  let mode: number;
  if (backup.blobRef) {
    bytes = await new FileHistoryBlobStore({ baseDir }).read(backup.blobRef);
    mode = backup.originMode ?? 0o600;
  } else {
    const backupPath = resolveBackupPath(sessionId, backup.backupFileName, baseDir);
    const metadata = await stat(backupPath);
    bytes = await readFile(backupPath);
    mode = metadata.mode & 0o777;
  }
  return {
    kind: "file",
    contentsBase64: bytes.toString("base64"),
    mode,
    fingerprint: fileStateFingerprint("file", mode, bytes),
  };
}

function serializeDurableFileState(state: FileHistoryRollbackState): FileHistoryDurableFileState {
  return state.kind === "file"
    ? {
        kind: "file",
        contentsBase64: state.bytes.toString("base64"),
        mode: state.mode,
        fingerprint: state.fingerprint,
      }
    : structuredClone(state);
}

async function restoreDurableFileState(
  filePath: string,
  state: FileHistoryDurableFileState,
): Promise<void> {
  await restoreRewindRollbackState(
    filePath,
    state.kind === "file"
      ? {
          kind: "file",
          bytes: Buffer.from(state.contentsBase64, "base64"),
          mode: state.mode,
          fingerprint: state.fingerprint,
        }
      : state,
  );
}

function durableStateAsSyntheticBackup(state: FileHistoryDurableFileState): FileHistoryBackup {
  return {
    backupFileName: state.kind === "missing" ? null : "durable-rewind-plan",
    version: 1,
    backupTime: new Date(0),
    ...(state.kind === "file" ? { originMode: state.mode } : {}),
  };
}

function parseDurableFileState(value: unknown, label: string): FileHistoryDurableFileState {
  const state = requireRecord(value, label);
  const kind = state["kind"];
  const fingerprint = requireSha256(state["fingerprint"], `${label}.fingerprint`);
  if (kind === "missing") {
    assertOnlyKeys(state, ["kind", "fingerprint"], label);
    if (fingerprint !== fileStateFingerprint("missing", undefined, "")) {
      throw new Error(`${label} fingerprint is invalid`);
    }
    return { kind, fingerprint };
  }
  if (kind === "file") {
    assertOnlyKeys(state, ["kind", "contentsBase64", "mode", "fingerprint"], label);
    const contentsBase64 = state["contentsBase64"];
    if (typeof contentsBase64 !== "string") throw new Error(`${label}.contentsBase64 is invalid`);
    const bytes = Buffer.from(contentsBase64, "base64");
    if (bytes.toString("base64") !== contentsBase64) throw new Error(`${label} base64 is invalid`);
    const mode = requireFileMode(state["mode"], `${label}.mode`);
    if (fingerprint !== fileStateFingerprint("file", mode, bytes)) {
      throw new Error(`${label} fingerprint is invalid`);
    }
    return { kind, contentsBase64, mode, fingerprint };
  }
  if (kind === "symlink") {
    assertOnlyKeys(state, ["kind", "target", "mode", "fingerprint"], label);
    const target = requireString(state["target"], `${label}.target`);
    const mode = requireFileMode(state["mode"], `${label}.mode`);
    if (fingerprint !== fileStateFingerprint("symlink", mode, target)) {
      throw new Error(`${label} fingerprint is invalid`);
    }
    return { kind, target, mode, fingerprint };
  }
  throw new Error(`${label}.kind is invalid`);
}

async function restoreRewindRollbackState(
  filePath: string,
  state: FileHistoryRollbackState,
): Promise<void> {
  if (state.kind === "missing") {
    await removeCreatedFileForRewind(filePath);
    return;
  }
  await mkdir(dirname(filePath), { recursive: true });
  const temporaryPath = join(dirname(filePath), `.pico-rewind-rollback-${randomUUID()}.tmp`);
  let committed = false;
  try {
    if (state.kind === "symlink") {
      await symlink(state.target, temporaryPath);
    } else {
      const handle = await open(temporaryPath, "wx", state.mode);
      try {
        await handle.writeFile(state.bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(temporaryPath, state.mode);
    }
    await rename(temporaryPath, filePath);
    committed = true;
  } finally {
    if (!committed) await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export async function fileHistoryDiffStat(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
): Promise<FileHistoryDiffStat> {
  const target = state.snapshots.find((s) => s.messageId === messageId);
  if (!target) {
    throw new Error(`FileHistory: 找不到 messageId=${messageId} 的快照`);
  }

  const filePaths = Array.from(
    new Set([...state.trackedFiles, ...target.trackedFileBackups.keys()]),
  ).sort();
  const files: FileHistoryDiffFileStat[] = [];

  for (const filePath of filePaths) {
    const backup = target.trackedFileBackups.get(filePath) ?? findFirstBackup(state, filePath);
    const before = await readSnapshotFileContent(backup, sessionId, baseDir);
    const after = await readCurrentFileContent(filePath);
    const afterMode = await readCurrentFileMode(filePath);
    const modeChanged =
      backup?.originMode !== undefined &&
      afterMode !== undefined &&
      backup.originMode !== afterMode;
    if (before === after && !modeChanged) continue;

    const changes = countLineChanges(before ?? "", after ?? "");
    files.push({
      filePath,
      status: classifyDiffFile(before, after),
      addedLines: changes.addedLines,
      removedLines: changes.removedLines,
    });
  }

  return {
    messageId,
    changedFileCount: files.length,
    addedLines: files.reduce((sum, file) => sum + file.addedLines, 0),
    removedLines: files.reduce((sum, file) => sum + file.removedLines, 0),
    files,
    ...(target.journalWarnings?.length
      ? { incomplete: true, warnings: [...target.journalWarnings] }
      : {}),
  };
}

/**
 * 读取某个 rewind point 到当前磁盘的完整 patch，供 TUI Changes 面板使用。
 * 此函数只读，不创建临时文件，也不改变 file-history state。
 */
export async function fileHistoryChanges(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
): Promise<FileHistoryChanges> {
  const target = state.snapshots.find((snapshot) => snapshot.messageId === messageId);
  if (!target) {
    throw new Error(`FileHistory: 找不到 messageId=${messageId} 的快照`);
  }
  const stat = await fileHistoryDiffStat(state, messageId, sessionId, baseDir);
  const files: FileHistoryFilePatch[] = [];
  for (const file of stat.files) {
    const backup =
      target.trackedFileBackups.get(file.filePath) ?? findFirstBackup(state, file.filePath);
    const before = await readSnapshotFileContent(backup, sessionId, baseDir);
    const current = await readCurrentFileState(file.filePath);
    const after = current.content;
    const afterMode = current.mode;
    files.push({
      ...file,
      currentFingerprint: current.fingerprint,
      patch: createUnifiedFilePatch({
        filePath: file.filePath,
        before,
        after,
        beforeMode: backup?.originMode,
        afterMode,
      }),
    });
  }
  return {
    ...stat,
    files,
    patch: files
      .map((file) => file.patch)
      .filter(Boolean)
      .join("\n\n"),
  };
}

/**
 * 只恢复 Changes 面板中已确认属于该 rewind point 的单个变化文件。
 * 任意未出现在当前 diff 的路径都会被拒绝，避免把 UI 字符串变成任意写入口。
 */
export async function fileHistoryRestoreFile(
  state: FileHistoryState,
  messageId: string,
  filePath: string,
  expectedCurrentFingerprint: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
): Promise<FileHistoryRestoreFileResult> {
  const target = state.snapshots.find((snapshot) => snapshot.messageId === messageId);
  if (!target) {
    throw new Error(`FileHistory: 找不到 messageId=${messageId} 的快照`);
  }
  const stat = await fileHistoryDiffStat(state, messageId, sessionId, baseDir);
  const changedFile = stat.files.find((file) => file.filePath === filePath);
  if (!changedFile) {
    throw new Error(`FileHistory: ${filePath} 不属于快照 ${messageId} 的当前变化`);
  }
  const backup = target.trackedFileBackups.get(filePath) ?? findFirstBackup(state, filePath);
  if (!backup) {
    throw new Error(`FileHistory: ${filePath} 缺少可恢复的写前状态`);
  }
  const verifyCurrentState = async (): Promise<CurrentFileState> => {
    const latest = await readCurrentFileState(filePath);
    if (latest.fingerprint !== expectedCurrentFingerprint) {
      throw new Error(`FileHistory: ${filePath} 在预览后又发生变化，请刷新 Changes 后重试`);
    }
    if (latest.kind !== "file" && latest.kind !== "missing") {
      throw new Error(`FileHistory: ${filePath} 当前不是普通文件，拒绝执行单文件恢复`);
    }
    return latest;
  };
  await verifyCurrentState();
  if (backup.backupFileName === null) {
    const latest = await verifyCurrentState();
    if (latest.kind === "file") await unlink(filePath);
  } else {
    await restoreFileHistoryBackup(filePath, backup, sessionId, baseDir, async () => {
      await verifyCurrentState();
    });
  }
  return { messageId, filePath, status: changedFile.status, restored: true };
}

interface CurrentFileState {
  kind: "file" | "missing" | "directory" | "symlink" | "special";
  content: string | undefined;
  mode: number | undefined;
  fingerprint: string;
}

/**
 * 单次读取生成 Changes 的比较状态。非普通文件也有独立指纹，避免把 missing、
 * 目录和 symlink 混为一谈后在恢复时递归删除后来出现的目录。
 */
async function readCurrentFileState(filePath: string): Promise<CurrentFileState> {
  try {
    const info = await lstat(filePath);
    if (info.isFile()) {
      const content = await readFile(filePath);
      const mode = info.mode & 0o777;
      return {
        kind: "file",
        content: content.toString("utf8"),
        mode,
        fingerprint: fileStateFingerprint("file", mode, content),
      };
    }
    if (info.isSymbolicLink()) {
      const target = await readlink(filePath);
      return {
        kind: "symlink",
        content: undefined,
        mode: undefined,
        fingerprint: fileStateFingerprint("symlink", info.mode & 0o777, target),
      };
    }
    const kind = info.isDirectory() ? "directory" : "special";
    return {
      kind,
      content: undefined,
      mode: undefined,
      fingerprint: fileStateFingerprint(
        kind,
        info.mode & 0o777,
        `${info.size}:${info.mtimeMs}:${info.ctimeMs}`,
      ),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        kind: "missing",
        content: undefined,
        mode: undefined,
        fingerprint: fileStateFingerprint("missing", undefined, ""),
      };
    }
    throw error;
  }
}

function fileStateFingerprint(
  kind: "file" | "missing" | "directory" | "symlink" | "special",
  mode: number | undefined,
  content: string | Buffer,
): string {
  const hash = createHash("sha256");
  hash.update(kind);
  hash.update("\0");
  hash.update(mode === undefined ? "" : String(mode));
  hash.update("\0");
  hash.update(content);
  return hash.digest("hex");
}

/**
 * 统计某条用户消息自身造成的文件变化：before 是该消息的 rewind point，
 * after 是下一条用户消息进入模型前的 point；末条消息则与当前磁盘比较。
 */
export async function fileHistoryMessageDiffStat(
  state: FileHistoryState,
  messageId: string,
  sessionId: string,
  baseDir: string = fileHistoryDefaultBaseDir(),
): Promise<FileHistoryDiffStat> {
  const targetIndex = state.snapshots.findIndex((snapshot) => snapshot.messageId === messageId);
  const target = state.snapshots[targetIndex];
  if (!target) {
    throw new Error(`FileHistory: 找不到 messageId=${messageId} 的快照`);
  }
  const next = state.snapshots[targetIndex + 1];
  const candidatePaths = Array.from(target.editedFilePaths);
  const files: FileHistoryDiffFileStat[] = [];

  for (const filePath of candidatePaths.sort()) {
    const beforeBackup =
      target.trackedFileBackups.get(filePath) ?? findFirstBackup(state, filePath);
    const before = await readSnapshotFileContent(beforeBackup, sessionId, baseDir);
    const afterBackup = next?.trackedFileBackups.get(filePath);
    const after = next
      ? await readSnapshotFileContent(afterBackup, sessionId, baseDir)
      : await readCurrentFileContent(filePath);
    const afterMode = next ? afterBackup?.originMode : await readCurrentFileMode(filePath);
    const modeChanged =
      beforeBackup?.originMode !== undefined &&
      afterMode !== undefined &&
      beforeBackup.originMode !== afterMode;
    if (before === after && !modeChanged) continue;
    const changes = countLineChanges(before ?? "", after ?? "");
    files.push({
      filePath,
      status: classifyDiffFile(before, after),
      addedLines: changes.addedLines,
      removedLines: changes.removedLines,
    });
  }

  return {
    messageId,
    changedFileCount: files.length,
    addedLines: files.reduce((sum, file) => sum + file.addedLines, 0),
    removedLines: files.reduce((sum, file) => sum + file.removedLines, 0),
    files,
    ...(target.journalWarnings?.length
      ? { incomplete: true, warnings: [...target.journalWarnings] }
      : {}),
  };
}

async function readSnapshotFileContent(
  backup: FileHistoryBackup | undefined,
  sessionId: string,
  baseDir: string,
): Promise<string | undefined> {
  if (!backup || backup.backupFileName === null) return undefined;
  if (backup.blobRef) {
    return (await new FileHistoryBlobStore({ baseDir }).read(backup.blobRef)).toString("utf8");
  }
  return readFile(resolveBackupPath(sessionId, backup.backupFileName, baseDir), "utf8");
}

async function readCurrentFileContent(filePath: string): Promise<string | undefined> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile()) return undefined;
    return await readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw err;
  }
}

async function readCurrentFileMode(filePath: string): Promise<number | undefined> {
  try {
    const info = await lstat(filePath);
    return info.isFile() ? info.mode & 0o777 : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function classifyDiffFile(
  before: string | undefined,
  after: string | undefined,
): FileHistoryDiffFileStatus {
  if (before === undefined) return "created";
  if (after === undefined) return "deleted";
  return "modified";
}

export function createUnifiedFilePatch(input: {
  filePath: string;
  before: string | undefined;
  after: string | undefined;
  beforeMode?: number | undefined;
  afterMode?: number | undefined;
}): string {
  const beforeLabel = input.before === undefined ? "/dev/null" : input.filePath;
  const afterLabel = input.after === undefined ? "/dev/null" : input.filePath;
  const lines: string[] = [`--- ${beforeLabel}`, `+++ ${afterLabel}`];
  if (input.before === undefined && input.afterMode !== undefined) {
    lines.unshift(`new file mode ${formatFileMode(input.afterMode)}`);
  } else if (input.after === undefined && input.beforeMode !== undefined) {
    lines.unshift(`deleted file mode ${formatFileMode(input.beforeMode)}`);
  } else if (
    input.beforeMode !== undefined &&
    input.afterMode !== undefined &&
    input.beforeMode !== input.afterMode
  ) {
    lines.unshift(
      `old mode ${formatFileMode(input.beforeMode)}`,
      `new mode ${formatFileMode(input.afterMode)}`,
    );
  }

  const beforeLines = splitDiffLines(input.before ?? "");
  const afterLines = splitDiffLines(input.after ?? "");
  if (input.before === input.after) return lines.join("\n");
  const prefixLength = commonPrefixLength(beforeLines, afterLines);
  const suffixLength = commonSuffixLength(beforeLines, afterLines, prefixLength);
  const beforeMiddle = beforeLines.slice(prefixLength, beforeLines.length - suffixLength);
  const afterMiddle = afterLines.slice(prefixLength, afterLines.length - suffixLength);
  lines.push(
    `@@ -${beforeLines.length === 0 ? 0 : 1},${beforeLines.length} +${
      afterLines.length === 0 ? 0 : 1
    },${afterLines.length} @@`,
    ...beforeLines.slice(0, prefixLength).flatMap((line) => renderDiffLine(" ", line)),
    ...buildLinePatch(beforeMiddle, afterMiddle),
    ...beforeLines
      .slice(beforeLines.length - suffixLength)
      .flatMap((line) => renderDiffLine(" ", line)),
  );
  return lines.join("\n");
}

interface DiffTextLine {
  text: string;
  /** false 表示该行到 EOF 时没有换行符。 */
  terminated: boolean;
}

/** Hirschberg LCS：保持完整、准确的上下文行，同时避免为大文件分配 O(n*m) 矩阵。 */
function buildLinePatch(before: readonly DiffTextLine[], after: readonly DiffTextLine[]): string[] {
  if (before.length === 0) return after.flatMap((line) => renderDiffLine("+", line));
  if (after.length === 0) return before.flatMap((line) => renderDiffLine("-", line));

  if (before.length === 1) {
    const commonIndex = after.findIndex((line) => sameDiffLine(line, before[0]!));
    if (commonIndex === -1) {
      return [
        ...renderDiffLine("-", before[0]!),
        ...after.flatMap((line) => renderDiffLine("+", line)),
      ];
    }
    return [
      ...after.slice(0, commonIndex).flatMap((line) => renderDiffLine("+", line)),
      ...renderDiffLine(" ", before[0]!),
      ...after.slice(commonIndex + 1).flatMap((line) => renderDiffLine("+", line)),
    ];
  }
  if (after.length === 1) {
    const commonIndex = before.findIndex((line) => sameDiffLine(line, after[0]!));
    if (commonIndex === -1) {
      return [
        ...before.flatMap((line) => renderDiffLine("-", line)),
        ...renderDiffLine("+", after[0]!),
      ];
    }
    return [
      ...before.slice(0, commonIndex).flatMap((line) => renderDiffLine("-", line)),
      ...renderDiffLine(" ", after[0]!),
      ...before.slice(commonIndex + 1).flatMap((line) => renderDiffLine("-", line)),
    ];
  }

  const beforeMiddle = Math.floor(before.length / 2);
  const leftScores = lcsLengthRow(before.slice(0, beforeMiddle), after);
  const rightScores = lcsLengthRow(before.slice(beforeMiddle).toReversed(), after.toReversed());
  let afterMiddle = 0;
  let bestScore = -1;
  for (let index = 0; index <= after.length; index++) {
    const score = leftScores[index]! + rightScores[after.length - index]!;
    if (score > bestScore) {
      bestScore = score;
      afterMiddle = index;
    }
  }
  return [
    ...buildLinePatch(before.slice(0, beforeMiddle), after.slice(0, afterMiddle)),
    ...buildLinePatch(before.slice(beforeMiddle), after.slice(afterMiddle)),
  ];
}

function lcsLengthRow(left: readonly DiffTextLine[], right: readonly DiffTextLine[]): number[] {
  let previous = new Array<number>(right.length + 1).fill(0);
  for (const leftLine of left) {
    const current = new Array<number>(right.length + 1).fill(0);
    for (let index = 0; index < right.length; index++) {
      current[index + 1] = sameDiffLine(leftLine, right[index]!)
        ? previous[index]! + 1
        : Math.max(previous[index + 1]!, current[index]!);
    }
    previous = current;
  }
  return previous;
}

function commonPrefixLength(left: readonly DiffTextLine[], right: readonly DiffTextLine[]): number {
  let length = 0;
  while (
    length < left.length &&
    length < right.length &&
    sameDiffLine(left[length]!, right[length]!)
  ) {
    length++;
  }
  return length;
}

function commonSuffixLength(
  left: readonly DiffTextLine[],
  right: readonly DiffTextLine[],
  prefixLength: number,
): number {
  let length = 0;
  while (
    length < left.length - prefixLength &&
    length < right.length - prefixLength &&
    sameDiffLine(left[left.length - length - 1]!, right[right.length - length - 1]!)
  ) {
    length++;
  }
  return length;
}

function formatFileMode(mode: number): string {
  return `100${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

function countLineChanges(
  before: string,
  after: string,
): { addedLines: number; removedLines: number } {
  const beforeLines = splitDiffLines(before);
  const afterLines = splitDiffLines(after);
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    sameDiffLine(beforeLines[prefix]!, afterLines[prefix]!)
  ) {
    prefix++;
  }

  let beforeEnd = beforeLines.length - 1;
  let afterEnd = afterLines.length - 1;
  while (
    beforeEnd >= prefix &&
    afterEnd >= prefix &&
    sameDiffLine(beforeLines[beforeEnd]!, afterLines[afterEnd]!)
  ) {
    beforeEnd--;
    afterEnd--;
  }

  const beforeMiddle = beforeLines.slice(prefix, beforeEnd + 1);
  const afterMiddle = afterLines.slice(prefix, afterEnd + 1);
  const common = longestCommonSubsequenceLength(beforeMiddle, afterMiddle);
  return {
    addedLines: afterMiddle.length - common,
    removedLines: beforeMiddle.length - common,
  };
}

function splitDiffLines(value: string): DiffTextLine[] {
  if (value.length === 0) return [];
  const terminatedAtEof = value.endsWith("\n");
  const lines = value.split("\n");
  if (terminatedAtEof) lines.pop();
  return lines.map((text, index) => ({
    text,
    terminated: index < lines.length - 1 || terminatedAtEof,
  }));
}

function longestCommonSubsequenceLength(
  left: readonly DiffTextLine[],
  right: readonly DiffTextLine[],
): number {
  if (left.length === 0 || right.length === 0) return 0;
  return lcsLengthRow(left, right)[right.length]!;
}

function sameDiffLine(left: DiffTextLine, right: DiffTextLine): boolean {
  return left.text === right.text && left.terminated === right.terminated;
}

function renderDiffLine(prefix: " " | "+" | "-", line: DiffTextLine): string[] {
  return line.terminated
    ? [`${prefix}${line.text}`]
    : [`${prefix}${line.text}`, "\\ No newline at end of file"];
}

interface PersistedFileLocationV2 {
  rootId: string;
  relativePath: string;
}

interface PersistedFileHistoryRootV2 {
  rootId: string;
  absolutePath: string;
}

interface PersistedFileHistoryBackupBaseV2 {
  version: number;
  backupTime: string;
  originMtimeMs?: number;
  originSize?: number;
  originMode?: number;
}

type PersistedFileHistoryBackupV2 =
  | (PersistedFileHistoryBackupBaseV2 & { kind: "missing" })
  | (PersistedFileHistoryBackupBaseV2 & {
      kind: "blob";
      blob: FileHistoryBlobRef;
    });

interface PersistedFileHistorySnapshotV2 {
  messageId: string;
  sourceMessageEventId: string;
  beforeSessionSeq: number;
  messageIndex: number;
  userPrompt: string;
  trackedFileBackups: Array<{
    location: PersistedFileLocationV2;
    backup: PersistedFileHistoryBackupV2;
  }>;
  timestamp: string;
  transcriptIndex?: number;
  collaborationMode?: "agent" | "plan" | "research";
  permissionMode?: "ask" | "auto" | "full-access";
  editedFilePaths: PersistedFileLocationV2[];
  journalWarnings?: string[];
}

interface PersistedFileHistoryStateV2 {
  schemaVersion: typeof FILE_HISTORY_MANIFEST_VERSION;
  revision: number;
  sessionId: string;
  roots: PersistedFileHistoryRootV2[];
  snapshots: PersistedFileHistorySnapshotV2[];
  trackedFiles: PersistedFileLocationV2[];
  snapshotSequence: number;
  fileVersions: Array<{ location: PersistedFileLocationV2; version: number }>;
}

/** manifest v2 → file_history/file_history_snapshots 行(票 08 拆行编码)。 */
function manifestToRow(
  manifest: PersistedFileHistoryStateV2,
  updatedAt: string,
): FileHistoryManifestRow {
  return {
    sessionId: manifest.sessionId,
    revision: manifest.revision,
    snapshotSequence: manifest.snapshotSequence,
    stateJson: JSON.stringify({
      schemaVersion: manifest.schemaVersion,
      sessionId: manifest.sessionId,
      roots: manifest.roots,
      trackedFiles: manifest.trackedFiles,
      fileVersions: manifest.fileVersions,
    }),
    updatedAt,
    snapshots: manifest.snapshots.map((snapshot, ordinal) => ({
      ordinal,
      beforeSessionSeq: snapshot.beforeSessionSeq,
      messageId: snapshot.messageId,
      sourceMessageEventId: snapshot.sourceMessageEventId,
      messageIndex: snapshot.messageIndex,
      userPrompt: snapshot.userPrompt,
      timestamp: snapshot.timestamp,
      snapshotJson: JSON.stringify({
        trackedFileBackups: snapshot.trackedFileBackups,
        editedFilePaths: snapshot.editedFilePaths,
        ...(snapshot.transcriptIndex !== undefined
          ? { transcriptIndex: snapshot.transcriptIndex }
          : {}),
        ...(snapshot.collaborationMode !== undefined
          ? { collaborationMode: snapshot.collaborationMode }
          : {}),
        ...(snapshot.permissionMode !== undefined
          ? { permissionMode: snapshot.permissionMode }
          : {}),
        ...(snapshot.journalWarnings !== undefined
          ? { journalWarnings: snapshot.journalWarnings }
          : {}),
      }),
    })),
  };
}

/** 行 → manifest v2;重建结果一律再走 parseFileHistoryManifestV2 全量校验。 */
function manifestFromRow(row: FileHistoryManifestRow): unknown {
  const state = JSON.parse(row.stateJson) as Record<string, unknown>;
  return {
    schemaVersion: FILE_HISTORY_MANIFEST_VERSION,
    revision: row.revision,
    sessionId: row.sessionId,
    roots: state["roots"],
    trackedFiles: state["trackedFiles"],
    snapshotSequence: row.snapshotSequence,
    fileVersions: state["fileVersions"],
    snapshots: row.snapshots.map((snapshot) => ({
      messageId: snapshot.messageId,
      sourceMessageEventId: snapshot.sourceMessageEventId,
      beforeSessionSeq: snapshot.beforeSessionSeq,
      messageIndex: snapshot.messageIndex,
      userPrompt: snapshot.userPrompt,
      timestamp: snapshot.timestamp,
      ...JSON.parse(snapshot.snapshotJson),
    })),
  };
}

async function saveFileHistoryState(
  state: FileHistoryState,
  sessionId: string,
  io: FileHistoryIo,
): Promise<void> {
  await withFileHistoryMutationLease(
    io.baseDir,
    `file-history-save:${sessionId}:${process.pid}`,
    async () => saveFileHistoryStateUnlocked(state, sessionId, io),
  );
}

async function saveFileHistoryStateUnlocked(
  state: FileHistoryState,
  sessionId: string,
  io: FileHistoryIo,
): Promise<void> {
  if (state.storageStatus === "degraded") {
    throw new FileHistoryDegradedError(state.storageError ?? "File History 处于只读降级状态");
  }
  try {
    await materializeFileHistoryBlobs(state, sessionId, io.baseDir);
  } catch (error) {
    state.storageStatus = "degraded";
    state.storageError = `File History backup 物化失败: ${errorMessage(error)}`;
    throw new FileHistoryDegradedError(state.storageError, error);
  }

  const roots = collectManifestRoots(state);
  const nextRevision = state.revision + 1;
  const manifest: PersistedFileHistoryStateV2 = {
    schemaVersion: FILE_HISTORY_MANIFEST_VERSION,
    revision: nextRevision,
    sessionId,
    roots: [...roots.values()].toSorted((left, right) => left.rootId.localeCompare(right.rootId)),
    snapshots: state.snapshots.map((snapshot) => {
      assertCanonicalUserBoundary(snapshot);
      return {
        messageId: snapshot.messageId,
        sourceMessageEventId: snapshot.sourceMessageEventId,
        beforeSessionSeq: snapshot.beforeSessionSeq,
        messageIndex: snapshot.messageIndex,
        userPrompt: snapshot.userPrompt,
        trackedFileBackups: Array.from(snapshot.trackedFileBackups, ([filePath, backup]) => ({
          location: encodeFileLocation(filePath, roots),
          backup: encodeBackupV2(backup),
        })),
        timestamp: snapshot.timestamp.toISOString(),
        ...(snapshot.transcriptIndex !== undefined
          ? { transcriptIndex: snapshot.transcriptIndex }
          : {}),
        ...(snapshot.collaborationMode !== undefined
          ? { collaborationMode: snapshot.collaborationMode }
          : {}),
        ...(snapshot.permissionMode !== undefined
          ? { permissionMode: snapshot.permissionMode }
          : {}),
        editedFilePaths: Array.from(snapshot.editedFilePaths, (filePath) =>
          encodeFileLocation(filePath, roots),
        ),
        ...(snapshot.journalWarnings !== undefined
          ? { journalWarnings: [...snapshot.journalWarnings] }
          : {}),
      };
    }),
    trackedFiles: Array.from(state.trackedFiles, (filePath) => encodeFileLocation(filePath, roots)),
    snapshotSequence: state.snapshotSequence,
    fileVersions: Array.from(state.fileVersions, ([filePath, version]) => ({
      location: encodeFileLocation(filePath, roots),
      version,
    })),
  };

  try {
    writeFileHistoryManifestRow(io.storageRoot, manifestToRow(manifest, new Date().toISOString()));
    state.revision = nextRevision;
    state.storageStatus = "healthy";
    state.storageError = undefined;
  } catch (error) {
    state.storageStatus = "degraded";
    state.storageError = `File History manifest v2 写入失败: ${errorMessage(error)}`;
    throw new FileHistoryDegradedError(state.storageError, error);
  }
}

function encodeBackupV2(backup: FileHistoryBackup): PersistedFileHistoryBackupV2 {
  const metadata: PersistedFileHistoryBackupBaseV2 = {
    version: backup.version,
    backupTime: backup.backupTime.toISOString(),
    ...(backup.originMtimeMs !== undefined ? { originMtimeMs: backup.originMtimeMs } : {}),
    ...(backup.originSize !== undefined ? { originSize: backup.originSize } : {}),
    ...(backup.originMode !== undefined ? { originMode: backup.originMode } : {}),
  };
  if (backup.backupFileName === null) return { kind: "missing", ...metadata };
  if (!backup.blobRef) throw new Error("File History backup 缺少 CAS 引用");
  return {
    kind: "blob",
    blob: backup.blobRef,
    ...metadata,
  };
}

export async function fileHistoryLoadState(
  state: FileHistoryState,
  sessionId: string,
  io: FileHistoryIo,
): Promise<boolean> {
  const row = readFileHistoryManifestRow(io.storageRoot, sessionId);
  if (row === undefined) return false;

  try {
    hydrateFileHistoryV2(state, parseFileHistoryManifestV2(manifestFromRow(row), sessionId));
    state.storageStatus = "healthy";
    state.storageError = undefined;
    return true;
  } catch (error) {
    state.storageStatus = "degraded";
    state.storageError = `File History manifest 无效，已转为只读降级: ${errorMessage(error)}`;
    throw new FileHistoryDegradedError(state.storageError, error);
  }
}

/**
 * Fork 仅发布一份新 manifest 行集，不复制不可变 CAS blob。这个 API 刻意
 * 不暴露 FileHistoryState，避免调用方在 clone 期间意外改写源会话。
 */
export async function fileHistoryCloneSession(
  sourceSessionId: string,
  targetSessionId: string,
  io: FileHistoryIo,
): Promise<FileHistoryCloneResult> {
  return withFileHistoryMutationLease(
    io.baseDir,
    `file-history-clone:${sourceSessionId}:${targetSessionId}:${process.pid}`,
    async () => fileHistoryCloneSessionUnlocked(sourceSessionId, targetSessionId, io),
  );
}

/**
 * 清理确定未发布 fork 的 FileHistory sidecar。只删除与当前 source
 * manifest 精确相同的克隆；任何差异都视为可能已被使用，fail closed。
 */
export async function fileHistoryDeleteClonedSession(
  sourceSessionId: string,
  targetSessionId: string,
  io: FileHistoryIo,
): Promise<boolean> {
  return withFileHistoryMutationLease(
    io.baseDir,
    `file-history-delete-clone:${sourceSessionId}:${targetSessionId}:${process.pid}`,
    async () => {
      const sourceRow = readFileHistoryManifestRow(io.storageRoot, sourceSessionId);
      const targetRow = readFileHistoryManifestRow(io.storageRoot, targetSessionId);
      if (!targetRow) return false;
      if (!sourceRow) {
        throw new FileHistoryCloneConflictError(
          sourceSessionId,
          targetSessionId,
          `File History 源 manifest 在克隆清理期间消失: ${sourceSessionId}`,
        );
      }
      const source = parseFileHistoryManifestV2(manifestFromRow(sourceRow), sourceSessionId);
      const target = parseFileHistoryManifestV2(manifestFromRow(targetRow), targetSessionId);
      if (!isDeepStrictEqual(target, { ...source, sessionId: targetSessionId })) {
        throw new FileHistoryCloneConflictError(
          sourceSessionId,
          targetSessionId,
          `File History 目标 manifest 已不是可清理的未发布克隆: ${targetSessionId}`,
        );
      }
      return deleteFileHistoryManifestRow(io.storageRoot, targetSessionId);
    },
  );
}

async function fileHistoryCloneSessionUnlocked(
  sourceSessionId: string,
  targetSessionId: string,
  io: FileHistoryIo,
): Promise<FileHistoryCloneResult> {
  const state = createFileHistoryState();
  const loaded = await fileHistoryLoadState(state, sourceSessionId, io);
  if (!loaded) {
    return {
      sourceSessionId,
      targetSessionId,
      created: false,
      blobCount: 0,
    };
  }
  if (state.storageStatus === "degraded") {
    throw new FileHistoryDegradedError(state.storageError ?? "File History 源会话处于只读降级状态");
  }

  const sourceRow = readFileHistoryManifestRow(io.storageRoot, sourceSessionId);
  if (!sourceRow) {
    throw new FileHistoryDegradedError("File History 源 manifest 行在克隆期间消失");
  }
  const sourceManifest = parseFileHistoryManifestV2(manifestFromRow(sourceRow), sourceSessionId);
  const targetManifest: PersistedFileHistoryStateV2 = {
    ...sourceManifest,
    sessionId: targetSessionId,
  };
  const blobRefs = collectManifestBlobRefs(sourceManifest);
  const blobStore = new FileHistoryBlobStore({ baseDir: io.baseDir });
  await Promise.all([...blobRefs.values()].map((ref) => blobStore.read(ref)));

  if (sourceSessionId === targetSessionId) {
    return {
      sourceSessionId,
      targetSessionId,
      created: false,
      blobCount: blobRefs.size,
    };
  }

  const existingRow = readFileHistoryManifestRow(io.storageRoot, targetSessionId);
  if (
    existingRow !== undefined ||
    !insertFileHistoryManifestRowIfAbsent(
      io.storageRoot,
      manifestToRow(targetManifest, new Date().toISOString()),
    )
  ) {
    // 目标已存在(或并发发布):回读比对,幂等相同/冲突不同。
    const finalRow = readFileHistoryManifestRow(io.storageRoot, targetSessionId);
    try {
      if (!finalRow) {
        throw new Error("File History 目标 manifest 行在克隆期间消失");
      }
      const existing = parseFileHistoryManifestV2(manifestFromRow(finalRow), targetSessionId);
      if (!isDeepStrictEqual(existing, targetManifest)) {
        throw new FileHistoryCloneConflictError(
          sourceSessionId,
          targetSessionId,
          `File History 目标会话已存在不同 manifest: ${targetSessionId}`,
        );
      }
    } catch (error) {
      if (error instanceof FileHistoryCloneConflictError) throw error;
      throw new FileHistoryCloneConflictError(
        sourceSessionId,
        targetSessionId,
        `File History 目标 manifest 无法作为幂等 fork 结果: ${errorMessage(error)}`,
      );
    }
    return {
      sourceSessionId,
      targetSessionId,
      created: false,
      blobCount: blobRefs.size,
    };
  }

  return {
    sourceSessionId,
    targetSessionId,
    created: true,
    blobCount: blobRefs.size,
  };
}

function collectManifestBlobRefs(
  manifest: PersistedFileHistoryStateV2,
): Map<string, FileHistoryBlobRef> {
  const refs = new Map<string, FileHistoryBlobRef>();
  for (const snapshot of manifest.snapshots) {
    for (const { backup } of snapshot.trackedFileBackups) {
      if (backup.kind !== "blob") continue;
      const existing = refs.get(backup.blob.digest);
      if (existing && existing.sizeBytes !== backup.blob.sizeBytes) {
        throw new FileHistoryDegradedError(
          `File History CAS 引用的同一 digest 声明了不同大小: ${backup.blob.digest}`,
        );
      }
      refs.set(backup.blob.digest, backup.blob);
    }
  }
  return refs;
}

function hydrateFileHistoryV2(
  state: FileHistoryState,
  manifest: PersistedFileHistoryStateV2,
): void {
  const roots = new Map(manifest.roots.map((root) => [root.rootId, root.absolutePath]));
  state.snapshots = manifest.snapshots.map((snapshot) => ({
    messageId: snapshot.messageId,
    sourceMessageEventId: snapshot.sourceMessageEventId,
    beforeSessionSeq: snapshot.beforeSessionSeq,
    messageIndex: snapshot.messageIndex,
    userPrompt: snapshot.userPrompt,
    trackedFileBackups: new Map(
      snapshot.trackedFileBackups.map(({ location, backup }) => [
        decodeFileLocation(location, roots),
        decodeBackupV2(backup),
      ]),
    ),
    timestamp: new Date(snapshot.timestamp),
    ...(snapshot.transcriptIndex !== undefined
      ? { transcriptIndex: snapshot.transcriptIndex }
      : {}),
    ...(snapshot.collaborationMode !== undefined
      ? { collaborationMode: snapshot.collaborationMode }
      : {}),
    ...(snapshot.permissionMode !== undefined ? { permissionMode: snapshot.permissionMode } : {}),
    editedFilePaths: new Set(
      snapshot.editedFilePaths.map((location) => decodeFileLocation(location, roots)),
    ),
    ...(snapshot.journalWarnings !== undefined
      ? { journalWarnings: [...snapshot.journalWarnings] }
      : {}),
  }));
  state.trackedFiles = new Set(
    manifest.trackedFiles.map((location) => decodeFileLocation(location, roots)),
  );
  state.snapshotSequence = manifest.snapshotSequence;
  state.fileVersions = new Map(
    manifest.fileVersions.map(({ location, version }) => [
      decodeFileLocation(location, roots),
      version,
    ]),
  );
  state.currentMessageId = undefined;
  state.revision = manifest.revision;
  state.roots = roots;
}

async function materializeFileHistoryBlobs(
  state: FileHistoryState,
  sessionId: string,
  baseDir: string,
): Promise<void> {
  const store = new FileHistoryBlobStore({ baseDir });
  const backups = new Set<FileHistoryBackup>();
  for (const snapshot of state.snapshots) {
    for (const backup of snapshot.trackedFileBackups.values()) backups.add(backup);
  }
  for (const backup of backups) {
    if (backup.backupFileName === null || backup.blobRef) continue;
    backup.blobRef = (
      await store.putFile(resolveBackupPath(sessionId, backup.backupFileName, baseDir))
    ).ref;
  }
}

function collectManifestRoots(state: FileHistoryState): Map<string, PersistedFileHistoryRootV2> {
  const roots = new Map<string, PersistedFileHistoryRootV2>();
  for (const [rootId, absolutePath] of state.roots) {
    if (!/^[A-Za-z0-9._-]+$/u.test(rootId) || !isAbsolute(absolutePath)) {
      throw new Error(`File History 注册根无效: ${rootId}`);
    }
    roots.set(rootId, { rootId, absolutePath: resolve(absolutePath) });
  }
  const paths = new Set<string>([...state.trackedFiles, ...state.fileVersions.keys()]);
  for (const snapshot of state.snapshots) {
    for (const path of snapshot.trackedFileBackups.keys()) paths.add(path);
    for (const path of snapshot.editedFilePaths) paths.add(path);
  }
  for (const filePath of paths) {
    if (!isAbsolute(filePath)) throw new Error(`File History 路径必须是绝对路径: ${filePath}`);
    const absolute = resolve(filePath);
    if ([...roots.values()].some((root) => isPathWithinRoot(root.absolutePath, absolute))) {
      continue;
    }
    const absolutePath = parse(absolute).root;
    const fallbackRootId = manifestRootId(absolutePath);
    const previous = roots.get(fallbackRootId);
    if (previous && previous.absolutePath !== absolutePath) {
      throw new Error(`File History rootId 冲突: ${fallbackRootId}`);
    }
    roots.set(fallbackRootId, { rootId: fallbackRootId, absolutePath });
  }
  return roots;
}

function manifestRootId(absolutePath: string): string {
  return `root-${createHash("sha256").update(absolutePath).digest("hex").slice(0, 16)}`;
}

function encodeFileLocation(
  filePath: string,
  roots: ReadonlyMap<string, PersistedFileHistoryRootV2>,
): PersistedFileLocationV2 {
  const absolute = resolve(filePath);
  const root = [...roots.values()]
    .filter((candidate) => isPathWithinRoot(candidate.absolutePath, absolute))
    .toSorted((left, right) => right.absolutePath.length - left.absolutePath.length)[0];
  if (!root) {
    throw new Error(`File History 缺少路径根: ${filePath}`);
  }
  const relativePath = relative(root.absolutePath, absolute).split(sep).join("/");
  assertSafeRelativePath(relativePath);
  return { rootId: root.rootId, relativePath };
}

function decodeFileLocation(
  location: PersistedFileLocationV2,
  roots: ReadonlyMap<string, string>,
): string {
  const root = roots.get(location.rootId);
  if (!root) throw new Error(`File History 引用了未知 rootId: ${location.rootId}`);
  assertSafeRelativePath(location.relativePath);
  const decoded = resolve(root, ...location.relativePath.split("/"));
  const relativeToRoot = relative(root, decoded);
  if (relativeToRoot.startsWith("..") || isAbsolute(relativeToRoot)) {
    throw new Error(`File History 路径越界: ${location.relativePath}`);
  }
  return decoded;
}

function assertSafeRelativePath(path: string): void {
  if (
    path.length === 0 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`File History relativePath 无效: ${path}`);
  }
}

function isPathWithinRoot(root: string, path: string): boolean {
  const relativePath = relative(resolve(root), resolve(path));
  return relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

function isPathWithinOrEqual(root: string, path: string): boolean {
  return resolve(root) === resolve(path) || isPathWithinRoot(root, path);
}

function parseFileHistoryManifestV2(
  value: unknown,
  expectedSessionId: string,
): PersistedFileHistoryStateV2 {
  const record = requireRecord(value, "v2 manifest");
  if (record["schemaVersion"] !== FILE_HISTORY_MANIFEST_VERSION) {
    throw new Error("File History manifest schemaVersion 不支持");
  }
  const sessionId = requireString(record["sessionId"], "sessionId");
  if (sessionId !== expectedSessionId) throw new Error("File History manifest sessionId 不匹配");
  const roots = requireArray(record["roots"], "roots").map((candidate, index) => {
    const root = requireRecord(candidate, `roots[${index}]`);
    const parsed = {
      rootId: requireString(root["rootId"], `roots[${index}].rootId`),
      absolutePath: requireAbsolutePath(root["absolutePath"], `roots[${index}].absolutePath`),
    } satisfies PersistedFileHistoryRootV2;
    if (!/^[A-Za-z0-9._-]+$/u.test(parsed.rootId)) throw new Error("File History rootId 无效");
    if (
      /^root-[a-f0-9]{16}$/u.test(parsed.rootId) &&
      manifestRootId(parsed.absolutePath) !== parsed.rootId
    ) {
      throw new Error("File History rootId 与 absolutePath 不匹配");
    }
    return parsed;
  });
  if (new Set(roots.map((root) => root.rootId)).size !== roots.length) {
    throw new Error("File History roots 存在重复 rootId");
  }
  const rootIds = new Set(roots.map((root) => root.rootId));
  const parseLocation = (candidate: unknown, label: string): PersistedFileLocationV2 => {
    const location = requireRecord(candidate, label);
    const parsed = {
      rootId: requireString(location["rootId"], `${label}.rootId`),
      relativePath: requireString(location["relativePath"], `${label}.relativePath`),
    } satisfies PersistedFileLocationV2;
    if (!rootIds.has(parsed.rootId)) throw new Error(`${label}.rootId 未定义`);
    assertSafeRelativePath(parsed.relativePath);
    return parsed;
  };
  const snapshots = requireArray(record["snapshots"], "snapshots").map((candidate, index) => {
    const snapshot = requireRecord(candidate, `snapshots[${index}]`);
    const parsed = {
      messageId: requireString(snapshot["messageId"], `snapshots[${index}].messageId`),
      sourceMessageEventId: requireString(
        snapshot["sourceMessageEventId"],
        `snapshots[${index}].sourceMessageEventId`,
      ),
      beforeSessionSeq: requireNonNegativeInteger(
        snapshot["beforeSessionSeq"],
        `snapshots[${index}].beforeSessionSeq`,
      ),
      messageIndex: requireNonNegativeInteger(
        snapshot["messageIndex"],
        `snapshots[${index}].messageIndex`,
      ),
      userPrompt: requireString(snapshot["userPrompt"], `snapshots[${index}].userPrompt`),
      trackedFileBackups: requireArray(
        snapshot["trackedFileBackups"],
        `snapshots[${index}].trackedFileBackups`,
      ).map((entry, backupIndex) => {
        const backup = requireRecord(entry, `trackedFileBackups[${backupIndex}]`);
        return {
          location: parseLocation(
            backup["location"],
            `trackedFileBackups[${backupIndex}].location`,
          ),
          backup: parseBackupV2(backup["backup"], `trackedFileBackups[${backupIndex}].backup`),
        };
      }),
      timestamp: requireDateString(snapshot["timestamp"], `snapshots[${index}].timestamp`),
      editedFilePaths: requireArray(
        snapshot["editedFilePaths"],
        `snapshots[${index}].editedFilePaths`,
      ).map((value, pathIndex) =>
        parseLocation(value, `snapshots[${index}].editedFilePaths[${pathIndex}]`),
      ),
      ...optionalSnapshotFieldsV2(snapshot, index),
    } satisfies PersistedFileHistorySnapshotV2;
    assertCanonicalUserBoundary(parsed);
    return parsed;
  });
  if (new Set(snapshots.map((snapshot) => snapshot.messageId)).size !== snapshots.length) {
    throw new Error("File History snapshots 存在重复 messageId");
  }
  return {
    schemaVersion: FILE_HISTORY_MANIFEST_VERSION,
    revision: requirePositiveInteger(record["revision"], "revision"),
    sessionId,
    roots,
    snapshots,
    trackedFiles: requireArray(record["trackedFiles"], "trackedFiles").map((entry, index) =>
      parseLocation(entry, `trackedFiles[${index}]`),
    ),
    snapshotSequence: requireNonNegativeInteger(record["snapshotSequence"], "snapshotSequence"),
    fileVersions: requireArray(record["fileVersions"], "fileVersions").map((entry, index) => {
      const item = requireRecord(entry, `fileVersions[${index}]`);
      return {
        location: parseLocation(item["location"], `fileVersions[${index}].location`),
        version: requireNonNegativeInteger(item["version"], `fileVersions[${index}].version`),
      };
    }),
  };
}

function parseBackupV2(value: unknown, label: string): PersistedFileHistoryBackupV2 {
  const backup = requireRecord(value, label);
  if (Object.hasOwn(backup, "legacyBackupFileName")) {
    throw new Error(`${label}.legacyBackupFileName 不再受支持`);
  }
  const metadata = {
    version: requireNonNegativeInteger(backup["version"], `${label}.version`),
    backupTime: requireDateString(backup["backupTime"], `${label}.backupTime`),
    ...parseBackupMetadata(backup, label),
  } satisfies PersistedFileHistoryBackupBaseV2;
  if (backup["kind"] === "missing") return { kind: "missing", ...metadata };
  if (backup["kind"] !== "blob") throw new Error(`${label}.kind 无效`);
  const blob = requireRecord(backup["blob"], `${label}.blob`);
  const ref = {
    algorithm: blob["algorithm"],
    digest: requireString(blob["digest"], `${label}.blob.digest`),
    sizeBytes: requireNonNegativeInteger(blob["sizeBytes"], `${label}.blob.sizeBytes`),
  };
  if (ref.algorithm !== "sha256" || !/^[a-f0-9]{64}$/u.test(ref.digest)) {
    throw new Error(`${label}.blob 无效`);
  }
  return {
    kind: "blob",
    blob: ref as FileHistoryBlobRef,
    ...metadata,
  };
}

function decodeBackupV2(backup: PersistedFileHistoryBackupV2): FileHistoryBackup {
  return {
    backupFileName: backup.kind === "missing" ? null : "cas",
    ...(backup.kind === "blob" ? { blobRef: backup.blob } : {}),
    version: backup.version,
    backupTime: new Date(backup.backupTime),
    ...(backup.originMtimeMs !== undefined ? { originMtimeMs: backup.originMtimeMs } : {}),
    ...(backup.originSize !== undefined ? { originSize: backup.originSize } : {}),
    ...(backup.originMode !== undefined ? { originMode: backup.originMode } : {}),
  };
}

function parseBackupMetadata(
  backup: Record<string, unknown>,
  label: string,
): Pick<PersistedFileHistoryBackupBaseV2, "originMtimeMs" | "originSize" | "originMode"> {
  const originMtimeMs = requireOptionalNonNegativeNumber(
    backup["originMtimeMs"],
    `${label}.originMtimeMs`,
  );
  const originSize = requireOptionalNonNegativeInteger(backup["originSize"], `${label}.originSize`);
  const originMode = requireOptionalNonNegativeInteger(backup["originMode"], `${label}.originMode`);
  if (originMode !== undefined && originMode > 0o777) throw new Error(`${label}.originMode 无效`);
  return {
    ...(originMtimeMs !== undefined ? { originMtimeMs } : {}),
    ...(originSize !== undefined ? { originSize } : {}),
    ...(originMode !== undefined ? { originMode } : {}),
  };
}

function optionalSnapshotFieldsV2(
  snapshot: Record<string, unknown>,
  index: number,
): Omit<
  PersistedFileHistorySnapshotV2,
  | "messageId"
  | "sourceMessageEventId"
  | "beforeSessionSeq"
  | "messageIndex"
  | "userPrompt"
  | "trackedFileBackups"
  | "timestamp"
  | "editedFilePaths"
> {
  return {
    ...optionalIntegerField(snapshot, "transcriptIndex", `snapshots[${index}]`),
    ...optionalCollaborationModeField(snapshot, index),
    ...optionalPermissionModeField(snapshot, index),
    ...optionalStringArrayField(snapshot, "journalWarnings", `snapshots[${index}]`, false),
  };
}

function optionalCollaborationModeField(
  snapshot: Record<string, unknown>,
  index: number,
): Pick<PersistedFileHistorySnapshotV2, "collaborationMode"> {
  const value = snapshot["collaborationMode"];
  if (value === undefined) return {};
  if (value !== "agent" && value !== "plan") {
    throw new Error(`snapshots[${index}].collaborationMode 无效`);
  }
  return { collaborationMode: value };
}

function optionalPermissionModeField(
  snapshot: Record<string, unknown>,
  index: number,
): Pick<PersistedFileHistorySnapshotV2, "permissionMode"> {
  const value = snapshot["permissionMode"];
  if (value === undefined) return {};
  if (value !== "ask" && value !== "auto" && value !== "full-access") {
    throw new Error(`snapshots[${index}].permissionMode 无效`);
  }
  return { permissionMode: value };
}

function optionalIntegerField(
  record: Record<string, unknown>,
  key: string,
  label: string,
): Record<string, number> {
  const value = record[key];
  if (value === undefined) return {};
  return { [key]: requireNonNegativeInteger(value, `${label}.${key}`) };
}

function optionalStringArrayField(
  record: Record<string, unknown>,
  key: string,
  label: string,
  absolutePaths: boolean,
): Record<string, string[]> {
  const value = record[key];
  if (value === undefined) return {};
  return {
    [key]: requireArray(value, `${label}.${key}`).map((item, index) =>
      absolutePaths
        ? requireAbsolutePath(item, `${label}.${key}[${index}]`)
        : requireString(item, `${label}.${key}[${index}]`),
    ),
  };
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecordValue(value)) throw new Error(`${label} 必须是 object`);
  return value;
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是 array`);
  return value;
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} 必须是非空字符串`);
  return value;
}

function requireSha256(value: unknown, label: string): string {
  const digest = requireString(value, label);
  if (!/^[0-9a-f]{64}$/u.test(digest)) throw new Error(`${label} 必须是 SHA-256`);
  return digest;
}

function requireFileMode(value: unknown, label: string): number {
  const mode = requireNonNegativeInteger(value, label);
  if (mode > 0o777) throw new Error(`${label} 超出文件权限范围`);
  return mode;
}

function assertOnlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  const allowed = new Set(keys);
  const extras = Object.keys(value).filter((key) => !allowed.has(key));
  if (extras.length > 0) throw new Error(`${label} 包含未知字段: ${extras.join(", ")}`);
}

function requireAbsolutePath(value: unknown, label: string): string {
  const path = requireString(value, label);
  if (!isAbsolute(path)) throw new Error(`${label} 必须是绝对路径`);
  return resolve(path);
}

function requireDateString(value: unknown, label: string): string {
  const date = requireString(value, label);
  if (!Number.isFinite(Date.parse(date))) throw new Error(`${label} 无效`);
  return date;
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} 必须是非负安全整数`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, label: string): number {
  const parsed = requireNonNegativeInteger(value, label);
  if (parsed === 0) throw new Error(`${label} 必须大于 0`);
  return parsed;
}

function requireOptionalNonNegativeInteger(value: unknown, label: string): number | undefined {
  return value === undefined ? undefined : requireNonNegativeInteger(value, label);
}

function requireOptionalNonNegativeNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} 必须是非负数`);
  }
  return value;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
