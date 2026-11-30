import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import {
  quarantineCorruptJson,
  writeFileAtomic,
  type AtomicJsonWriteOptions,
  type QuarantinedJson,
} from "./atomic-json.js";
import { ensurePrivateDirectory } from "./secure-file.js";

/**
 * 版本化 JSON 配置的唯一读写原语（GOV-11）。
 *
 * Store 只提供 schema/迁移（`decode`/`empty`）与业务变更函数；文件缺失、空文件、
 * 严格 JSON 解析、私有目录/文件模式、原子发布与损坏 quarantine 都在这里。
 * 跨进程锁与 revision/CAS 由需要它们的 Store 保留（`beforeWrite` 复检钩子）。
 */
export interface VersionedJsonStoreOptions<T> {
  readonly filePath: string;
  /** 严格解码：负责版本校验/迁移，无效输入直接抛错。 */
  readonly decode: (value: unknown) => T;
  /** 文件缺失或为空时的初始值。 */
  readonly empty: () => T;
  /** 写入前的序列化投影（默认直接序列化 decode 的返回值）。 */
  readonly encode?: (value: T) => unknown;
  /**
   * revision 计算：默认 sha256(文件原始字节)，缺失文件收到空串。
   * 语义 revision（如按配置内容哈希）由 Store 覆盖。
   */
  readonly revision?: (value: T, raw: string) => string;
  /** 读取/解析失败时的行为：throw（默认）、fallback 到 empty，或 quarantine 后 fallback。 */
  readonly onInvalid?: "throw" | "fallback" | "quarantine";
  readonly directoryMode?: number;
  readonly fileMode?: number;
  readonly durability?: NonNullable<AtomicJsonWriteOptions["durability"]>;
  /** false 时目录由调用方创建/授权（如工作区文件）。 */
  readonly manageDirectory?: boolean;
}

export interface VersionedJsonSnapshot<T> {
  readonly value: T;
  readonly revision: string;
  /** 文件缺失或为空时为 undefined；需要原始字节语义的调用方使用。 */
  readonly raw: string | undefined;
}

export interface VersionedJsonWriteOptions {
  /** 发布前复检（锁所有权、目标仍可写等）；抛错即清理临时文件。 */
  readonly beforeWrite?: () => void | Promise<void>;
}

export interface VersionedJsonUpdateOptions extends VersionedJsonWriteOptions {
  /** 提供时执行乐观并发校验；不一致抛 VersionedJsonRevisionConflictError。 */
  readonly expectedRevision?: string;
}

export class VersionedJsonRevisionConflictError extends Error {
  readonly code = "VERSIONED_JSON_REVISION_CONFLICT" as const;

  constructor(
    readonly expectedRevision: string,
    readonly actualRevision: string,
  ) {
    super(`配置已更改: expected ${expectedRevision}, actual ${actualRevision}`);
    this.name = "VersionedJsonRevisionConflictError";
  }
}

export class VersionedJsonStore<T> {
  readonly filePath: string;
  private readonly options: VersionedJsonStoreOptions<T>;
  private readonly directoryMode: number;
  private readonly fileMode: number;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: VersionedJsonStoreOptions<T>) {
    this.options = options;
    this.filePath = options.filePath;
    this.directoryMode = options.directoryMode ?? 0o700;
    this.fileMode = options.fileMode ?? 0o600;
  }

  async read(): Promise<VersionedJsonSnapshot<T>> {
    try {
      const raw = await this.readRaw();
      if (raw === undefined || raw.trim() === "") return this.emptySnapshot(undefined);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch (error) {
        throw new Error(`配置文件 JSON 已损坏: ${this.filePath}`, { cause: error });
      }
      const value = this.options.decode(parsed);
      return { value, revision: this.revision(value, raw), raw };
    } catch (error) {
      if (this.options.onInvalid === "quarantine") {
        await this.quarantine({
          readError: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
        return this.emptySnapshot(undefined);
      }
      if (this.options.onInvalid === "fallback") return this.emptySnapshot(undefined);
      throw error;
    }
  }

  async write(
    value: T,
    options: VersionedJsonWriteOptions = {},
  ): Promise<VersionedJsonSnapshot<T>> {
    const encoded = this.options.encode ? this.options.encode(value) : value;
    const raw = `${JSON.stringify(encoded, null, 2)}\n`;
    if (this.options.manageDirectory !== false) {
      await ensurePrivateDirectory(dirname(this.filePath));
    }
    await writeFileAtomic(this.filePath, raw, {
      fileMode: this.fileMode,
      directoryMode: this.directoryMode,
      manageDirectory: this.options.manageDirectory !== false,
      ...(this.options.durability ? { durability: this.options.durability } : {}),
      ...(options.beforeWrite
        ? {
            beforeRename: async () => {
              await options.beforeWrite?.();
            },
          }
        : {}),
    });
    return { value, revision: this.revision(value, raw), raw };
  }

  /**
   * 进程内串行读-改-写；跨进程并发由 Store 的锁保护（通过 `beforeWrite` 复检）。
   * 变更后内容未变化时不写盘，保持“无变化不触碰文件”的既有语义。
   */
  async update(
    mutator: (value: T) => T,
    options: VersionedJsonUpdateOptions = {},
  ): Promise<VersionedJsonSnapshot<T>> {
    const operation = async (): Promise<VersionedJsonSnapshot<T>> => {
      const current = await this.read();
      if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision) {
        throw new VersionedJsonRevisionConflictError(options.expectedRevision, current.revision);
      }
      const next = mutator(current.value);
      if (this.encodeJson(next) === this.encodeJson(current.value)) return current;
      return await this.write(next, options);
    };
    const queued = this.mutationQueue.then(operation, operation);
    this.mutationQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return await queued;
  }

  /** 把损坏文件移到 `.corrupt.<ts>.<uuid>` 并写入诊断；文件不存在时返回 undefined。 */
  async quarantine(diagnostic: Record<string, unknown> = {}): Promise<QuarantinedJson | undefined> {
    try {
      await lstat(this.filePath);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    }
    return await quarantineCorruptJson(this.filePath, {
      store: "versioned-json",
      ...diagnostic,
    });
  }

  private emptySnapshot(raw: string | undefined): VersionedJsonSnapshot<T> {
    const value = this.options.empty();
    return { value, revision: this.revision(value, ""), raw };
  }

  private revision(value: T, raw: string): string {
    return this.options.revision
      ? this.options.revision(value, raw)
      : createHash("sha256").update(raw).digest("hex");
  }

  private encodeJson(value: T): string {
    return JSON.stringify(this.options.encode ? this.options.encode(value) : value);
  }

  private async readRaw(): Promise<string | undefined> {
    let before;
    try {
      before = await lstat(this.filePath);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return undefined;
      throw error;
    }
    if (before.isSymbolicLink() || !before.isFile()) {
      throw new Error(`配置路径必须是普通文件，不能是符号链接: ${this.filePath}`);
    }
    let handle: FileHandle | undefined;
    try {
      handle = await open(this.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error(`读取配置时文件已被替换: ${this.filePath}`);
      }
      return await handle.readFile("utf8");
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return error.code === code;
}
