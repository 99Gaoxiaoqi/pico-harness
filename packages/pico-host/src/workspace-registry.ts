import { execFile } from "node:child_process";
import { isNodeCode } from "@pico/core/errors";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { isPicoIsolatedTemporaryWorkspace } from "@pico/storage/pico-paths";

export interface WorkspaceRuntime {
  readonly workspace: string;
  close(): Promise<void> | void;
  /** Whether bounded close returned while this runtime still owns live execution resources. */
  hasPendingOwnership(): boolean;
  /** Settles only when those resources are safe for a replacement daemon to own. */
  waitForOwnershipRelease(): Promise<void>;
}

export interface WorkspaceRuntimeFactory<T extends WorkspaceRuntime> {
  create(workspacePath: string): Promise<T>;
}

/** Resolves a folder to the identity the registry keys runtimes by (Git worktree top level). */
export type WorkspacePathResolver = (workspacePath: string) => Promise<string>;

/** Owns one runtime per canonical Git worktree or physical folder. */
export class WorkspaceRuntimeRegistry<T extends WorkspaceRuntime> {
  private readonly runtimes = new Map<string, Promise<T>>();
  private readonly releases = new Map<string, Promise<void>>();
  private lifecycleState: "open" | "closing" | "closed" = "open";
  private closePromise?: Promise<void>;
  private readonly pendingOwnershipReleases = new Set<Promise<void>>();

  constructor(
    private readonly factory: WorkspaceRuntimeFactory<T>,
    private readonly resolveWorkspacePath: WorkspacePathResolver = resolveWorkspaceTopLevel,
  ) {}

  async get(workspacePath: string): Promise<T> {
    this.assertOpen();
    const resolvedPath = await this.resolveWorkspacePath(workspacePath);
    const activeRelease = this.releases.get(resolvedPath);
    if (activeRelease) await activeRelease;
    this.assertOpen();
    let runtime = this.runtimes.get(resolvedPath);
    if (!runtime) {
      runtime = Promise.resolve().then(() => {
        this.assertOpen();
        return this.factory.create(resolvedPath);
      });
      this.runtimes.set(resolvedPath, runtime);
    }
    try {
      const resolved = await runtime;
      this.assertOpen();
      // await 期间该 runtime 可能被并发 release 删除并开始 close；若注册项已不是
      // 当初读到的 runtime，绝不把正在 close 的实例交出去，重走 get 取最新实例。
      if (this.runtimes.get(resolvedPath) !== runtime) {
        return this.get(workspacePath);
      }
      return resolved;
    } catch (error) {
      if (this.runtimes.get(resolvedPath) === runtime) this.runtimes.delete(resolvedPath);
      throw error;
    }
  }

  /** Read-only lookup that never constructs or replaces a workspace runtime. */
  async peek(workspacePath: string): Promise<T | undefined> {
    const resolvedPath = await this.resolveWorkspacePath(workspacePath);
    const runtime = this.runtimes.get(resolvedPath);
    if (!runtime) return undefined;
    const resolved = await runtime;
    return this.runtimes.get(resolvedPath) === runtime ? resolved : undefined;
  }

  /** Release one workspace without closing the process-wide registry. */
  async release(workspacePath: string): Promise<void> {
    this.assertOpen();
    let resolvedPath: string;
    try {
      resolvedPath = await this.resolveWorkspacePath(workspacePath);
    } catch (error) {
      if (!isNodeCode(error, "ENOENT")) throw error;
      // Registrations store canonical absolute paths. A workspace may be deleted
      // before unregister, so release the previously indexed key without realpath.
      resolvedPath = resolve(workspacePath);
    }
    const activeRelease = this.releases.get(resolvedPath);
    if (activeRelease) return activeRelease;
    const runtime = this.runtimes.get(resolvedPath);
    if (!runtime) return;
    if (this.runtimes.get(resolvedPath) === runtime) this.runtimes.delete(resolvedPath);
    const release = this.closeRuntimes([runtime], true);
    this.releases.set(resolvedPath, release);
    // On rejection the line below is not reached, intentionally keeping a failed
    // fence: ownership was not proven released, so replacement must fail closed.
    await release;
    if (this.releases.get(resolvedPath) === release) this.releases.delete(resolvedPath);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.lifecycleState = "closing";
    const runtimes = [...this.runtimes.values()];
    this.runtimes.clear();
    this.closePromise = Promise.allSettled([...this.releases.values()])
      .then(async (releases) => {
        const releaseFailure = releases.find((result) => result.status === "rejected");
        await this.closeRuntimes(runtimes);
        if (releaseFailure?.status === "rejected") throw releaseFailure.reason;
      })
      .finally(() => {
        this.lifecycleState = "closed";
      });
    return this.closePromise;
  }

  private async closeRuntimes(
    runtimes: readonly Promise<T>[],
    waitForOwnership = false,
  ): Promise<void> {
    const resolutions = await Promise.allSettled(runtimes);
    const resolved = resolutions.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    const closes = await Promise.allSettled(resolved.map(async (runtime) => runtime.close()));
    const closeFailure = closes.find((result) => result.status === "rejected");
    const ownershipRelease = Promise.all(
      resolved.map(async (runtime) => runtime.waitForOwnershipRelease()),
    ).then(() => {
      if (closeFailure?.status === "rejected") throw closeFailure.reason;
    });
    this.pendingOwnershipReleases.add(ownershipRelease);
    void ownershipRelease
      .finally(() => this.pendingOwnershipReleases.delete(ownershipRelease))
      .catch(() => undefined);
    void ownershipRelease.catch(() => undefined);

    const resolutionFailure = resolutions.find((result) => result.status === "rejected");
    if (resolutionFailure?.status === "rejected") throw resolutionFailure.reason;
    if (waitForOwnership) {
      await ownershipRelease;
      return;
    }
    if (closeFailure?.status === "rejected") throw closeFailure.reason;
  }

  hasPendingOwnership(): boolean {
    return this.pendingOwnershipReleases.size > 0;
  }

  async waitForOwnershipRelease(): Promise<void> {
    while (this.pendingOwnershipReleases.size > 0) {
      await Promise.all([...this.pendingOwnershipReleases]);
    }
  }

  private assertOpen(): void {
    if (this.lifecycleState !== "open") {
      throw new Error("Workspace Runtime registry 正在关闭");
    }
  }
}

/**
 * Resolve the Git worktree top level a workspace path belongs to, or the physical
 * folder itself when it is not inside a worktree. This is a Git-aware routing
 * identity, not the storage workspace identity: use
 * `@pico/storage/workspace-path` `canonicalizeWorkspacePath` for storage keys.
 */
export async function resolveWorkspaceTopLevel(
  workspacePath: string,
  picoHome?: string,
): Promise<string> {
  const physicalPath = await realpath(resolve(workspacePath));
  if (isPicoIsolatedTemporaryWorkspace(physicalPath, picoHome ? { picoHome } : {}))
    return physicalPath;
  const gitTopLevel = await resolveGitTopLevel(physicalPath);
  return gitTopLevel ? realpath(resolve(gitTopLevel)) : physicalPath;
}

export function resolveGitBranch(workspacePath: string): Promise<string | undefined> {
  return new Promise((resolveResult, reject) => {
    execFile(
      "git",
      ["branch", "--show-current"],
      {
        cwd: workspacePath,
        encoding: "utf8",
        env: gitDiscoveryEnvironment(process.env),
        maxBuffer: 64 * 1024,
        timeout: 5_000,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          if (error.code === "ENOENT" || /not a git repository/iu.test(detail)) {
            resolveResult(undefined);
            return;
          }
          // 与 resolveGitTopLevel 相同的环境拦截降级：git 启动被挂起时按
          // 分支不可知处理，不阻塞 workspace 注册。
          if (
            error.killed ||
            error.code === "ETIMEDOUT" ||
            error.code === "EACCES" ||
            error.code === "EPERM"
          ) {
            resolveResult(undefined);
            return;
          }
          reject(new Error(`Pico 无法解析 Git 分支 ${workspacePath}：${detail}`, { cause: error }));
          return;
        }
        resolveResult(stdout.trim() || undefined);
      },
    );
  });
}

function resolveGitTopLevel(workspacePath: string): Promise<string | undefined> {
  return new Promise((resolveResult, reject) => {
    execFile(
      "git",
      ["rev-parse", "--show-toplevel"],
      {
        cwd: workspacePath,
        encoding: "utf8",
        env: gitDiscoveryEnvironment(process.env),
        maxBuffer: 64 * 1024,
        timeout: 5_000,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          if (error.code === "ENOENT" || /not a git repository/iu.test(detail)) {
            // Folder mode remains available when Git is absent or this is not a worktree.
            resolveResult(undefined);
            return;
          }
          // git 无法给出答案时按物理目录降级为 folder mode：workspace 注册/订阅
          // 是 daemon 可用性关键路径，不能因 git 环境异常而整体不可用。覆盖三类：
          // 启动被环境挂起后超时强杀（killed，实测安全 agent 可间歇挂起 git.exe
          // 启动数秒）、spawn 被拦截（EACCES/EPERM）、显式超时。注意 EACCES/
          // EPERM 是快速确定性失败，归入降级是可���性优先的取舍（fail-loud 会把
          // 整个 daemon 打挂）；快速非零退出（git 可执行但确定性失败）仍 fail-loud。
          if (
            error.killed ||
            error.code === "ETIMEDOUT" ||
            error.code === "EACCES" ||
            error.code === "EPERM"
          ) {
            resolveResult(undefined);
            return;
          }
          reject(
            new Error(`Pico 无法解析 Git 工作树 ${workspacePath}：${detail}`, { cause: error }),
          );
          return;
        }
        resolveResult(stdout.trim() || undefined);
      },
    );
  });
}

function gitDiscoveryEnvironment(environment: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const isolated = Object.fromEntries(
    Object.entries(environment).filter(([name]) => !name.toUpperCase().startsWith("GIT_")),
  );
  return { ...isolated, LANG: "C", LC_ALL: "C" };
}
