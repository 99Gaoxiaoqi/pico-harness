// 日志端口（GOV-29）。
//
// core 只声明结构化日志契约与无 I/O 的格式化/级别过滤：
// - 不引用全局 console、不写 stdout/stderr、不读取环境变量；
// - pico-host 用 pino 实现端口；Desktop/Relay 等入口注入 console adapter；
// - CLI 面向用户的输出仍由 TerminalReporter 负责，不走日志端口。

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogContext = object;

/**
 * 结构化日志端口。参数顺序与 pino 一致：`logger.warn({ key }, "message")`
 * 或 `logger.warn("message")`，以便 pico-host 直接复用现有调用点。
 */
export type LoggerMethod = (contextOrMessage: LogContext | string, message?: string) => void;

export interface Logger {
  readonly debug: LoggerMethod;
  readonly info: LoggerMethod;
  readonly warn: LoggerMethod;
  readonly error: LoggerMethod;
}

/** 测试/禁用日志用实现；不产生任何输出。 */
export const silentLogger: Logger = Object.freeze({
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
});

/** console adapter 只需要一个写 stderr 的入口；不绑定全局 console。 */
export interface ConsoleLogSink {
  error(message?: unknown, ...optionalParams: unknown[]): void;
}

export interface ConsoleLoggerOptions {
  /** 文本模式前缀，例如 `pico-desktop`。JSON 模式写入 `logger` 字段。 */
  readonly prefix?: string;
  /** 每行输出一个 JSON 对象，适合桌面/服务入口采集。 */
  readonly json?: boolean;
  /** 低于该级别的记录被丢弃；默认输出全部级别。 */
  readonly minimumLevel?: LogLevel;
}

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/**
 * 创建 console 日志适配器。所有级别写 `sink.error`（stderr），
 * 避免污染 CLI 的 stdout 产品输出。
 */
export function createConsoleLogger(
  sink: ConsoleLogSink,
  options: ConsoleLoggerOptions = {},
): Logger {
  const minimum = options.minimumLevel === undefined ? 0 : LEVEL_ORDER[options.minimumLevel];

  const write = (level: LogLevel, first: LogContext | string, message?: string): void => {
    if (LEVEL_ORDER[level] < minimum) return;
    const context = typeof first === "string" ? {} : first;
    const text = typeof first === "string" ? first : (message ?? "");

    if (options.json) {
      const payload = {
        ...context,
        ...(options.prefix === undefined ? {} : { logger: options.prefix }),
        level,
        msg: text,
      };
      let line: string;
      try {
        line = JSON.stringify(payload, jsonReplacer);
      } catch {
        line = JSON.stringify({
          ...(options.prefix === undefined ? {} : { logger: options.prefix }),
          level,
          msg: text,
          context: "[Unserializable]",
        });
      }
      sink.error(line);
      return;
    }

    const entries = Object.entries(context);
    const details = entries.length === 0 ? "" : ` ${formatContext(entries)}`;
    sink.error(
      `${options.prefix === undefined ? "" : `${options.prefix} `}[${level}] ${text}${details}`,
    );
  };

  return Object.freeze({
    debug: (first: LogContext | string, message?: string) => write("debug", first, message),
    info: (first: LogContext | string, message?: string) => write("info", first, message),
    warn: (first: LogContext | string, message?: string) => write("warn", first, message),
    error: (first: LogContext | string, message?: string) => write("error", first, message),
  });
}

function formatContext(entries: readonly (readonly [string, unknown])[]): string {
  return entries.map(([key, value]) => `${key}=${formatContextValue(value)}`).join(" ");
}

function formatContextValue(value: unknown): string {
  if (typeof value === "string") return /[\s"]/u.test(value) ? JSON.stringify(value) : value;
  try {
    return JSON.stringify(value, jsonReplacer) ?? String(value);
  } catch {
    return "[Unserializable]";
  }
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}
