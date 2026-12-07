/** 统一错误类型与文本安全化。 */

/**
 * 窗口关闭后调用其它命令的指引文案。
 *
 * 文案取自插件 i18n `client.browser_closed`（1.16.0），保证与 1.x 模型可见文本一致；
 * shell 侧不改写文案。
 */
export const BROWSER_CLOSED_MESSAGE =
  "Browser is closed. Call open_window to open it first, then retry.";

/** 业务/传输错误：携带稳定错误码与建议 HTTP 状态。 */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 200) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
  }
}

/** 把未知异常规整为可读文本（不包含堆栈）。 */
export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/** 把未知异常规整为 AppError；已有 AppError 原样返回。 */
export function toAppError(error: unknown, fallbackCode = "internal_error"): AppError {
  if (error instanceof AppError) return error;
  return new AppError(fallbackCode, toErrorMessage(error));
}

/**
 * 模型可见文本脱敏：掩码绝对路径与令牌样式片段，并做末尾截断。
 * 只用于错误/日志出口；不得依赖它保护业务数据。
 */
export function sanitizeText(input: string, maxLength = 2000): string {
  if (!input) return "";
  let text = input
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, "<path>")
    .replace(/\\\\[^\s"'<>|]+/g, "<unc>")
    .replace(/(^|[\s("'=])\/(?:[^\s"'<>|]+\/)+[^\s"'<>|]*/g, "$1<path>")
    .replace(/(x-bt-token\s*[:=]\s*)[^\s,;]+/gi, "$1<redacted>")
    .replace(/("?(?:token|password)"?\s*:\s*")[^"]+(")/gi, "$1<redacted>$2");
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…`;
  return text;
}
