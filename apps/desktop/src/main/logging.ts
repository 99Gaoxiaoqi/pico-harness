import { createConsoleLogger } from "@pico/core/logging";

/** Desktop main 的结构化 stderr 日志；不占用 stdout，也不伪装成 CLI 产品输出。 */
export const mainLogger = createConsoleLogger(console, { prefix: "pico-desktop" });
