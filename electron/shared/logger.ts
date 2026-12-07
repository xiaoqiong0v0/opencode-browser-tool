import type { LoggerLike } from "./types.js";
import { sanitizeText } from "./errors.js";

/** 日志前缀；release 形态下由插件转发 stdout/stderr 进共享日志。 */
const DEFAULT_PREFIX = "bt-electron";

/** 测试/静默场景使用的空实现。 */
export const silentLogger: LoggerLike = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function formatMeta(meta: unknown): string {
  if (meta === undefined) return "";
  if (meta instanceof Error) return ` ${meta.name}: ${sanitizeText(meta.message, 500)}`;
  try {
    const text = typeof meta === "string" ? meta : JSON.stringify(meta);
    return text ? ` ${sanitizeText(text, 1000)}` : "";
  } catch {
    return "";
  }
}

/**
 * 创建一个最小日志器。输出统一经 sanitizeText，避免路径/令牌进入日志。
 * @param prefix 日志前缀
 */
export function createLogger(prefix = DEFAULT_PREFIX): LoggerLike {
  const write = (level: string, message: string, meta?: unknown): void => {
    // 仅写 stderr：主进程 stdout 由插件转发，避免污染 TUI 正常输出。
    process.stderr.write(`[${prefix}][${level}] ${sanitizeText(message)}${formatMeta(meta)}\n`);
  };
  return {
    debug: (message, meta) => write("debug", message, meta),
    info: (message, meta) => write("info", message, meta),
    warn: (message, meta) => write("warn", message, meta),
    error: (message, meta) => write("error", message, meta),
  };
}
