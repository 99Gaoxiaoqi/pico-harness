// 环境变量唯一权威（GOV-28）。
//
// 本文件只声明“产品读取哪些环境变量、如何解析、哪些含敏感值”，不做 I/O：
// - 不读取 process.env（组合根负责传入），不推导用户目录；
// - 平台探测键（PATH/SystemRoot/WINDIR 等）允许调用方直读，见 PLATFORM_ENV_KEYS；
// - 业务模块消费 parsePicoEnv 的解析结果，不再手写 `!== "0"`、`.trim()`、`Number(...)`。
//
// 防回归：tests/integration/engineering/env-schema-contract.test.ts 扫描生产源码，
// 任何未在 PICO_ENV_SCHEMA 或 PLATFORM_ENV_KEYS 声明的按键读取都会失败。

/** 组合根传入的环境来源；结构化兼容 `process.env`。 */
export type PicoEnvSource = Readonly<Record<string, string | undefined>>;

export type PicoEnvVarKind =
  | "string"
  | "path"
  | "integer"
  | "enum"
  | "flag"
  | "presence"
  | "defaultOn"
  | "truthy";

export interface PicoEnvVarSpec {
  readonly kind: PicoEnvVarKind;
  readonly description: string;
  /** 仅 enum 使用；值域之外回退到 defaultValue。 */
  readonly values?: readonly string[];
  /** 仅字面量默认值；涉及用户目录的默认路径由调用方拼接。 */
  readonly defaultValue?: string;
  /** 敏感值：允许解析与进程内注入，禁止进入日志/错误信息/持久配置。 */
  readonly sensitive?: boolean;
}

/**
 * 产品环境变量 schema。键名即环境变量名；新增变量必须先在此声明。
 * kind 语义：
 * - string/path: 去首尾空白；空字符串视为未设置
 * - integer: 去空白后必须是整数；非法值视为未设置
 * - enum: 值域内取值；非法值回退 defaultValue
 * - flag: 仅 "1" 为真
 * - presence: 任意非空值（含 "0"）为真
 * - defaultOn: 除 "0" 外为真（默认开启）
 * - truthy: "1" / "true" / "on"（大小写不敏感）为真
 */
export const PICO_ENV_SCHEMA = {
  // 产品配置
  PICO_HOME: {
    kind: "path",
    description: "Device-local Pico state root (default ~/.pico).",
  },
  PICO_PERSISTENCE: {
    kind: "defaultOn",
    description: "Runtime event persistence; set 0 to disable.",
    defaultValue: "1",
  },
  PICO_FILE_HISTORY_DIR: {
    kind: "path",
    description: "Override file-history snapshot directory (default $PICO_HOME/file-history).",
  },
  PICO_TRACE: {
    kind: "truthy",
    description: "Export a per-request trace JSON.",
  },
  PICO_RELAY_HOME: {
    kind: "path",
    description: "Remote relay state root (default ~/.pico-relay).",
  },
  LOG_LEVEL: {
    kind: "enum",
    description: "Engine log level.",
    values: ["fatal", "error", "warn", "info", "debug", "trace", "silent"],
    defaultValue: "info",
  },
  TUI_DEBUG: {
    kind: "presence",
    description: "Enable TUI debug diagnostics.",
  },

  // Shell / 平台集成
  PICO_SHELL_PATH: {
    kind: "path",
    description: "Override the host shell executable (bash/sh or pwsh/powershell).",
  },
  CODEX_SHELL: {
    kind: "flag",
    description: "Codex-hosted TUI terminal grid negotiation marker.",
  },

  // Provider / 搜索凭证（敏感值不得记录）
  LLM_BASE_URL: {
    kind: "string",
    description: "One-shot /provider import-env endpoint input.",
  },
  LLM_API_KEY: {
    kind: "string",
    description: "One-shot /provider import-env credential input.",
    sensitive: true,
  },
  LLM_API_KEYS: {
    kind: "string",
    description: "One-shot /provider import-env credential rotation input.",
    sensitive: true,
  },
  LLM_MODEL: {
    kind: "string",
    description: "One-shot /provider import-env default model input.",
  },
  LLM_MODELS: {
    kind: "string",
    description: "One-shot /provider import-env additional model input.",
  },
  SEARCH_API_BASE: {
    kind: "string",
    description: "External web_search endpoint.",
  },
  SEARCH_API_KEY: {
    kind: "string",
    description: "External web_search credential.",
    sensitive: true,
  },

  // 外部会话目录（导入 Codex/Claude/OpenCode 历史）
  CODEX_HOME: {
    kind: "path",
    description: "Codex session directory (default ~/.codex).",
  },
  CLAUDE_CONFIG_DIR: {
    kind: "path",
    description: "Claude Code config directory.",
  },
  CLAUDE_HOME: {
    kind: "path",
    description: "Legacy Claude Code home directory.",
  },
  OPENCODE_DB_PATH: {
    kind: "path",
    description: "OpenCode session database path.",
  },

  // 进程内部/沙箱协议（由 Pico 自己写入子进程，不是用户配置）
  PICO_XATTR_HELPER_ONLY: {
    kind: "flag",
    description: "Internal: xattr helper process mode.",
  },
  PICO_SANDBOX_ACL_TRACE: {
    kind: "flag",
    description: "Internal: propagate sandbox ACL tracing to the native broker.",
  },
  PICO_COMMIT_BOUND_TARGET: {
    kind: "path",
    description: "Internal: Windows commit-bound target path.",
  },
  PICO_UNSAFE_KEYCHAIN_CLI: {
    kind: "flag",
    description: "Internal local-dev escape hatch for the macOS keychain CLI adapter.",
  },
  PICO_GATEWAY_BUILD_ID: {
    kind: "string",
    description: "Internal: remote gateway build identifier.",
  },
  PICO_GATEWAY_SUPERVISION_GENERATION: {
    kind: "integer",
    description: "Internal: remote gateway supervision generation.",
  },
} as const satisfies Record<string, PicoEnvVarSpec>;

export type PicoEnvKey = keyof typeof PICO_ENV_SCHEMA;

export const PICO_ENV_KEYS: readonly PicoEnvKey[] = Object.freeze(
  Object.keys(PICO_ENV_SCHEMA) as PicoEnvKey[],
);

/** 平台探测键：允许白名单直读；不属于产品配置。 */
export const PLATFORM_ENV_KEYS = Object.freeze([
  "PATH",
  "Path",
  "SystemRoot",
  "WINDIR",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CommonProgramFiles",
  "TEMP",
  "TMP",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_DATA_HOME",
  "SHELL",
  "ComSpec",
  "TERM",
  "NODE_ENV",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "PATHEXT",
  "SYSTEMDRIVE",
  "ALLUSERSPROFILE",
  "OS",
  "PROCESSOR_ARCHITECTURE",
]);

export type PlatformEnvKey = (typeof PLATFORM_ENV_KEYS)[number];

const PLATFORM_ENV_KEY_SET: ReadonlySet<string> = new Set(PLATFORM_ENV_KEYS);

export function isPlatformEnvKey(key: string): key is PlatformEnvKey {
  return PLATFORM_ENV_KEY_SET.has(key);
}

/** 解析后的产品环境；所有字段在解析时定型，调用方不再做二次解析。 */
export interface PicoEnv {
  readonly PICO_HOME: string | undefined;
  readonly PICO_PERSISTENCE: boolean;
  readonly PICO_FILE_HISTORY_DIR: string | undefined;
  readonly PICO_TRACE: boolean;
  readonly PICO_RELAY_HOME: string | undefined;
  readonly LOG_LEVEL: string;
  readonly TUI_DEBUG: boolean;
  readonly PICO_SHELL_PATH: string | undefined;
  readonly CODEX_SHELL: boolean;
  readonly LLM_BASE_URL: string | undefined;
  readonly LLM_API_KEY: string | undefined;
  readonly LLM_API_KEYS: string | undefined;
  readonly LLM_MODEL: string | undefined;
  readonly LLM_MODELS: string | undefined;
  readonly SEARCH_API_BASE: string | undefined;
  readonly SEARCH_API_KEY: string | undefined;
  readonly CODEX_HOME: string | undefined;
  readonly CLAUDE_CONFIG_DIR: string | undefined;
  readonly CLAUDE_HOME: string | undefined;
  readonly OPENCODE_DB_PATH: string | undefined;
  readonly PICO_XATTR_HELPER_ONLY: boolean;
  readonly PICO_SANDBOX_ACL_TRACE: boolean;
  readonly PICO_COMMIT_BOUND_TARGET: string | undefined;
  readonly PICO_UNSAFE_KEYCHAIN_CLI: boolean;
  readonly PICO_GATEWAY_BUILD_ID: string | undefined;
  readonly PICO_GATEWAY_SUPERVISION_GENERATION: number | undefined;
}

/**
 * 解析产品环境变量。纯函数：不改写 source，不抛错，不记录日志。
 * 空值/非法值按“未设置”处理；enum 非法值回退 defaultValue。
 */
export function parsePicoEnv(source: PicoEnvSource): PicoEnv {
  const traceValue = readString(source.PICO_TRACE)?.toLowerCase();
  const logLevel = readString(source.LOG_LEVEL)?.toLowerCase();
  const generationText = readString(source.PICO_GATEWAY_SUPERVISION_GENERATION);
  const generation = generationText === undefined ? undefined : Number(generationText);
  return Object.freeze({
    PICO_HOME: readString(source.PICO_HOME),
    PICO_PERSISTENCE: source.PICO_PERSISTENCE !== "0",
    PICO_FILE_HISTORY_DIR: readString(source.PICO_FILE_HISTORY_DIR),
    PICO_TRACE: traceValue === "1" || traceValue === "true" || traceValue === "on",
    PICO_RELAY_HOME: readString(source.PICO_RELAY_HOME),
    LOG_LEVEL:
      logLevel !== undefined &&
      (PICO_ENV_SCHEMA.LOG_LEVEL.values as readonly string[]).includes(logLevel)
        ? logLevel
        : "info",
    TUI_DEBUG: readString(source.TUI_DEBUG) !== undefined,
    PICO_SHELL_PATH: readString(source.PICO_SHELL_PATH),
    CODEX_SHELL: readFlag(source.CODEX_SHELL),
    LLM_BASE_URL: readString(source.LLM_BASE_URL),
    LLM_API_KEY: readString(source.LLM_API_KEY),
    LLM_API_KEYS: readString(source.LLM_API_KEYS),
    LLM_MODEL: readString(source.LLM_MODEL),
    LLM_MODELS: readString(source.LLM_MODELS),
    SEARCH_API_BASE: readString(source.SEARCH_API_BASE),
    SEARCH_API_KEY: readString(source.SEARCH_API_KEY),
    CODEX_HOME: readString(source.CODEX_HOME),
    CLAUDE_CONFIG_DIR: readString(source.CLAUDE_CONFIG_DIR),
    CLAUDE_HOME: readString(source.CLAUDE_HOME),
    OPENCODE_DB_PATH: readString(source.OPENCODE_DB_PATH),
    PICO_XATTR_HELPER_ONLY: readFlag(source.PICO_XATTR_HELPER_ONLY),
    PICO_SANDBOX_ACL_TRACE: readFlag(source.PICO_SANDBOX_ACL_TRACE),
    PICO_COMMIT_BOUND_TARGET: readString(source.PICO_COMMIT_BOUND_TARGET),
    PICO_UNSAFE_KEYCHAIN_CLI: readFlag(source.PICO_UNSAFE_KEYCHAIN_CLI),
    PICO_GATEWAY_BUILD_ID: readString(source.PICO_GATEWAY_BUILD_ID),
    PICO_GATEWAY_SUPERVISION_GENERATION:
      generation !== undefined && Number.isSafeInteger(generation) ? generation : undefined,
  });
}

/** 标记为 sensitive 的键；日志/错误信息不得输出其值。 */
export const PICO_ENV_SENSITIVE_KEYS: readonly PicoEnvKey[] = Object.freeze(
  PICO_ENV_KEYS.filter((key) => (PICO_ENV_SCHEMA[key] as PicoEnvVarSpec).sensitive === true),
);

function readString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function readFlag(value: string | undefined): boolean {
  return value?.trim() === "1";
}
