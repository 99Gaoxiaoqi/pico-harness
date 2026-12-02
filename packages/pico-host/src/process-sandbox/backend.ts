import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSandboxEnvironment,
  runtimeReadAliases,
  runtimeReadRoots,
  WINDOWS_RESTRICTED_NODE_OPTIONS,
} from "./environment.js";
import { isWithinRoot, normalizeRoots } from "./policy.js";
import {
  SandboxViolationError,
  type ManagedSpawnRequest,
  type SandboxBackend,
  type SandboxPolicy,
  type SandboxSpawnPlan,
} from "./sandbox-types.js";

export function buildManagedSpawnPlan(request: ManagedSpawnRequest): SandboxSpawnPlan {
  const platform = request.platform ?? process.platform;
  const env = buildSandboxEnvironment(
    request.env ?? process.env,
    request.policy,
    platform,
    request.explicitEnvKeys,
  );
  if (request.policy.profile === "danger-full-access") {
    return {
      backend: "none",
      command: request.command,
      args: [...request.args],
      env,
      sandboxed: false,
      profile: request.policy.profile,
    };
  }
  if (platform === "win32") {
    // AppContainer 不获得盘符根 DACL；Node 默认 realpath 会逐级 lstat 到 C:\\。
    // 这是宿主在清洗后固定的兼容参数，不恢复用户提供的 NODE_OPTIONS。
    env.NODE_OPTIONS = WINDOWS_RESTRICTED_NODE_OPTIONS;
    // 该模块会被 terminal-bench bundle 以只含 process-sandbox 的独立夹具加载，
    // 不能引入 @pico/core 等 workspace 依赖；内部协议键在此直读。
    if (process.env.PICO_SANDBOX_ACL_TRACE === "1") {
      env.PICO_SANDBOX_ACL_TRACE = "1";
    }
  }

  const policy = withRuntimeRoots(request.policy, request.command, env, platform);
  const backend = detectSandboxBackend(
    platform,
    request.arch ?? process.arch,
    request.backendExecutable,
  );
  if (backend === "unavailable") {
    throw new SandboxViolationError(
      "sandbox_unavailable",
      `当前 ${platform}/${request.arch ?? process.arch} 宿主没有可用的 OS 沙箱后端，已拒绝 ${request.origin}。`,
    );
  }
  const backendPath =
    request.backendExecutable ?? resolveBundledSandboxExecutable(platform, request.arch);
  if (
    request.backendExecutable === undefined &&
    (policy.writeRoots.some((root) => isWithinRoot(root, backendPath)) ||
      policy.writeFiles?.some((path) => resolve(path) === resolve(backendPath)))
  ) {
    throw new SandboxViolationError(
      "sandbox_unavailable",
      "原生沙箱后端位于目标进程可写目录，拒绝把可替换资源作为信任边界。",
    );
  }

  switch (backend) {
    case "macos-seatbelt":
      return {
        backend,
        command: request.backendExecutable ?? "/usr/bin/sandbox-exec",
        args: [
          "-p",
          buildMacosProfile(
            policy,
            runtimeReadAliases(request.command, env, platform, policy.readRoots),
            // File Worker verifies the cwd identity even when reading an external target.
            // Grant only exact metadata access, never cwd contents or descendants.
            request.origin === "file-worker" ? normalizeRoots([request.cwd]) : [],
          ),
          request.command,
          ...request.args,
        ],
        env,
        sandboxed: true,
        profile: policy.profile,
      };
    case "linux-bubblewrap":
      return {
        backend,
        command: backendPath,
        args: buildBubblewrapArgs(
          policy,
          request.command,
          request.args,
          request.cwd,
          request.origin === "file-worker",
        ),
        env,
        sandboxed: true,
        profile: policy.profile,
      };
    case "windows-appcontainer": {
      const controlRoot =
        request.controlRoot ??
        policy.windowsControlRoot ??
        resolve(dirname(policy.scratchRoot), ".windows-broker-control");
      if (policy.readRoots.some((root) => isWithinRoot(root, controlRoot))) {
        throw new SandboxViolationError(
          "policy_compilation_failed",
          "Windows Broker 控制目录不得对目标进程可见。",
        );
      }
      if (policy.network === "allow" && !policy.windowsNetworkReceipt) {
        throw new SandboxViolationError(
          "sandbox_unavailable",
          "Windows 受限进程缺少当前任务的联网准备凭据，已拒绝启动。",
        );
      }
      if (request.origin === "file-worker" && policy.network !== "deny") {
        throw new SandboxViolationError("network_denied", "File Worker 始终禁止联网。");
      }
      return {
        backend,
        command: backendPath,
        args: buildWindowsBrokerArgs(
          policy,
          request.command,
          request.args,
          request.cwd,
          controlRoot,
          request.origin === "file-worker" ? request.cwd : undefined,
          request.origin,
        ),
        env,
        sandboxed: true,
        profile: policy.profile,
      };
    }
    default:
      throw new SandboxViolationError("policy_compilation_failed", `无法编译后端 ${backend}`);
  }
}

export function buildWindowsBrokerArgs(
  policy: SandboxPolicy,
  command: string,
  args: readonly string[],
  cwd: string,
  controlRoot = resolve(dirname(policy.scratchRoot), ".windows-broker-control"),
  metadataRoot?: string,
  origin?: ManagedSpawnRequest["origin"],
): string[] {
  const result = [
    "--profile",
    policy.profile,
    "--cwd",
    cwd,
    "--scratch",
    policy.scratchRoot,
    "--generation",
    String(policy.generation),
    "--control-root",
    controlRoot,
  ];
  if (origin) result.push("--origin", origin);
  if (policy.network === "allow") {
    if (!policy.windowsNetworkReceipt) {
      throw new SandboxViolationError("sandbox_unavailable", "Windows 联网凭据缺失。");
    }
    if (policy.boundaryRevision === undefined) {
      throw new SandboxViolationError("sandbox_unavailable", "Windows 联网边界版本缺失。");
    }
    if (!policy.windowsTaskId) {
      throw new SandboxViolationError("sandbox_unavailable", "Windows 联网任务标识缺失。");
    }
    result.push("--network-receipt", policy.windowsNetworkReceipt);
    result.push("--boundary-revision", String(policy.boundaryRevision));
    result.push("--task-id", policy.windowsTaskId);
  }
  for (const root of policy.readRoots) result.push("--read-root", root);
  for (const root of policy.writeRoots) result.push("--write-root", root);
  for (const path of policy.readFiles ?? []) result.push("--read-file", path);
  for (const path of policy.writeFiles ?? []) result.push("--write-file", path);
  if (metadataRoot !== undefined) result.push("--metadata-root", metadataRoot);
  result.push("--", command, ...args);
  return result;
}

export function detectSandboxBackend(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
  overrideExecutable?: string,
): SandboxBackend {
  if (overrideExecutable) {
    if (!existsSync(overrideExecutable)) return "unavailable";
    return platform === "darwin"
      ? "macos-seatbelt"
      : platform === "linux"
        ? "linux-bubblewrap"
        : platform === "win32"
          ? "windows-appcontainer"
          : "unavailable";
  }
  if (platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) return "macos-seatbelt";
  if (
    (platform === "linux" || platform === "win32") &&
    isVerifiedBundledExecutable(resolveBundledSandboxExecutable(platform, arch), platform)
  ) {
    return platform === "linux" ? "linux-bubblewrap" : "windows-appcontainer";
  }
  return "unavailable";
}

export function isVerifiedBundledExecutable(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!existsSync(executable) || !existsSync(`${executable}.sha256`)) return false;
  try {
    if (platform !== "win32") accessSync(executable, constants.X_OK);
    const expected = readFileSync(`${executable}.sha256`, "utf8").trim().split(/\s+/u)[0];
    if (!expected || !/^[a-f0-9]{64}$/u.test(expected)) return false;
    const actual = createHash("sha256").update(readFileSync(executable)).digest("hex");
    return actual === expected;
  } catch {
    return false;
  }
}

export function buildMacosProfile(
  policy: SandboxPolicy,
  readAliases: readonly string[] = [],
  metadataPaths: readonly string[] = [],
): string {
  const metadataRoots = [
    ...new Set([
      ...metadataPaths,
      ...macosMetadataAncestors([
        ...policy.readRoots,
        ...policy.writeRoots,
        ...(policy.readFiles ?? []),
        ...(policy.writeFiles ?? []),
        ...readAliases,
        ...metadataPaths,
      ]),
    ]),
  ];
  const rules = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow process-exec)",
    "(allow process-info* (target same-sandbox))",
    "(allow signal (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow ipc-posix-sem)",
    "(allow user-preference-read)",
    '(allow mach-lookup (global-name "com.apple.cfprefsd.agent") (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.PowerManagement.control"))',
    '(allow system-mac-syscall (mac-policy-name "vnguard"))',
    '(allow system-mac-syscall (require-all (mac-policy-name "Sandbox") (mac-syscall-number 67)))',
    '(allow file-read* file-test-existence (literal "/"))',
    '(allow file-read-metadata file-test-existence (literal "/etc") (literal "/tmp") (literal "/var") (literal "/System/Volumes") (literal "/System/Volumes/Data"))',
    ...metadataRoots.map(
      (root) => `(allow file-read-metadata file-test-existence (literal ${sbplString(root)}))`,
    ),
    '(allow file-read* file-test-existence (literal "/dev/null") (literal "/dev/tty") (literal "/dev/random") (literal "/dev/urandom"))',
    '(allow file-read* file-write* (regex #"^/dev/fd/(0|1|2)$"))',
    '(allow file-read* file-write* (literal "/dev/null") (literal "/dev/tty"))',
    '(allow file-read-metadata (literal "/dev") (regex #"^/dev/.*$"))',
    ...policy.readRoots.map(
      (root) => `(allow file-read* file-test-existence (subpath ${sbplString(root)}))`,
    ),
    ...policy.readRoots.map((root) => `(allow file-map-executable (subpath ${sbplString(root)}))`),
    ...(policy.readFiles ?? []).map(
      (path) => `(allow file-read* file-test-existence (literal ${sbplString(path)}))`,
    ),
    ...(policy.writeFiles ?? []).map(
      (path) => `(allow file-read* file-test-existence (literal ${sbplString(path)}))`,
    ),
    ...(policy.readFiles ?? []).map(
      (path) => `(allow file-map-executable (literal ${sbplString(path)}))`,
    ),
    ...readAliases.map(
      (root) => `(allow file-read* file-test-existence (subpath ${sbplString(root)}))`,
    ),
    ...readAliases.map((root) => `(allow file-map-executable (subpath ${sbplString(root)}))`),
    ...policy.writeRoots.map((root) => `(allow file-write* (subpath ${sbplString(root)}))`),
    ...(policy.writeFiles ?? []).map((path) => `(allow file-write* (literal ${sbplString(path)}))`),
  ];
  if (policy.network === "allow") rules.push("(allow network*)");
  return rules.join("\n");
}

function macosMetadataAncestors(roots: readonly string[]): string[] {
  const ancestors = new Set<string>();
  for (const root of roots) {
    let current = dirname(root);
    while (current !== "/" && current !== ".") {
      ancestors.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return [...ancestors].sort((left, right) => left.length - right.length);
}

export function buildBubblewrapArgs(
  policy: SandboxPolicy,
  command: string,
  args: readonly string[],
  cwd: string,
  createEmptyCwd = false,
): string[] {
  const writeRoots = normalizeRoots(policy.writeRoots);
  const readRoots = normalizeRoots(policy.readRoots).filter(
    (root) => !writeRoots.some((writable) => isWithinRoot(writable, root)),
  );
  const result = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--unshare-user",
    ...(policy.network === "allow" ? ["--share-net"] : []),
    "--disable-userns",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
  ];
  // A new exact file has no bind target yet. Give File Worker an empty cwd path in
  // its private mount namespace without exposing siblings from the host workspace.
  if (createEmptyCwd) {
    result.push("--dir", cwd);
    // Missing exact-file targets cannot be bind-mounted. Recreate only their
    // directory path in the private namespace so the Worker can verify an
    // existing nested parent without exposing any host siblings.
    for (const parent of new Set((policy.readFiles ?? []).map((path) => dirname(path)))) {
      if (parent !== cwd) result.push("--dir", parent);
    }
  }
  // Keep the conventional loader and executable paths visible even on usr-merged hosts.
  // Policy normalization resolves symlinks such as /bin -> /usr/bin and /lib64 ->
  // /usr/lib64; binding the lexical aliases restores those ABI paths without granting
  // anything beyond the already-authorized, read-only system runtime trees.
  for (const root of ["/bin", "/sbin", "/lib", "/lib64"]) {
    result.push("--ro-bind-try", root, root);
  }
  for (const root of readRoots) result.push("--ro-bind-try", root, root);
  for (const root of writeRoots) result.push("--bind", root, root);
  for (const path of policy.readFiles ?? []) result.push("--ro-bind-try", path, path);
  for (const path of policy.writeFiles ?? []) result.push("--bind", path, path);
  result.push("--chdir", cwd, "--", command, ...args);
  return result;
}

export function resolveBundledSandboxExecutable(
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): string {
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const executable = platform === "win32" ? "pico-appcontainer-broker.exe" : "bwrap";
  const resourceDirectory = `sandbox/${platform}-${arch}`;
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const candidates = [
    ...(resourcesPath ? [resolve(resourcesPath, resourceDirectory, executable)] : []),
    resolve(moduleDirectory, "../../../resources", resourceDirectory, executable),
    resolve(moduleDirectory, "../../../../resources", resourceDirectory, executable),
    resolve(moduleDirectory, "../../../../../resources", resourceDirectory, executable),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

function withRuntimeRoots(
  policy: SandboxPolicy,
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): SandboxPolicy {
  const networkRoots =
    platform === "linux" && policy.network === "allow"
      ? [
          "/etc/resolv.conf",
          "/etc/hosts",
          "/etc/nsswitch.conf",
          "/etc/ssl/certs",
          "/usr/share/ca-certificates",
        ]
      : [];
  return {
    ...policy,
    readRoots: normalizeRoots([
      ...policy.readRoots,
      ...runtimeReadRoots(command, env, platform),
      ...networkRoots,
    ]),
  };
}

function sbplString(value: string): string {
  return JSON.stringify(value);
}
