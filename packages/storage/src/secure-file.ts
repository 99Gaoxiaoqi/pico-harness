import { chmod, lstat, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "./atomic-json.js";

/** Ensure a private state directory exists without accepting symlink indirection. */
export async function ensurePrivateDirectory(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error(`拒绝使用符号链接目录: ${path}`);
    if (!stat.isDirectory()) throw new Error(`期望私有目录: ${path}`);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  await chmod(path, 0o700);
}

/** Refuse non-regular files and symlinks before reading or publishing private state. */
export async function assertRegularNonSymlink(path: string): Promise<"present" | "missing"> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error(`拒绝读写符号链接: ${path}`);
    if (!stat.isFile()) throw new Error(`期望普通文件: ${path}`);
    return "present";
  } catch (error) {
    if (isErrno(error, "ENOENT")) return "missing";
    throw error;
  }
}

/** Atomically publish private, owner-only state after checking the target is not a symlink. */
export async function writePrivateFileAtomic(path: string, content: string): Promise<void> {
  await ensurePrivateDirectory(dirname(path));
  await assertRegularNonSymlink(path);
  await writeFileAtomic(path, content, {
    fileMode: 0o600,
    directoryMode: 0o700,
    beforeRename: async () => {
      await assertRegularNonSymlink(path);
    },
  });
}

/** Atomically write a workspace-owned file while rejecting a symlinked target. */
export async function writeWorkspaceFileAtomic(path: string, content: string): Promise<void> {
  const directory = dirname(path);
  try {
    const stat = await lstat(directory);
    if (stat.isSymbolicLink()) throw new Error(`拒绝使用符号链接目录: ${directory}`);
    if (!stat.isDirectory()) throw new Error(`期望目录: ${directory}`);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    await mkdir(directory, { recursive: true });
  }
  await assertRegularNonSymlink(path);
  await writeFileAtomic(path, content, {
    fileMode: 0o600,
    manageDirectory: false,
    beforeRename: async () => {
      await assertRegularNonSymlink(path);
    },
  });
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
