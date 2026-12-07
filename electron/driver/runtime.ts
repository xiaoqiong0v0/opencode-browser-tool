import type { EvalOptions, Json } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";

interface ExceptionDetails {
  text?: string;
  exception?: { description?: string; value?: unknown };
  lineNumber?: number;
  columnNumber?: number;
  url?: string;
}

interface EvaluateResponse {
  result?: {
    type?: string;
    subtype?: string;
    value?: unknown;
    description?: string;
    unserializableValue?: string;
  };
  exceptionDetails?: ExceptionDetails;
}

function exceptionText(details: ExceptionDetails | undefined): string {
  if (!details) return "evaluation failed";
  const description = details.exception?.description || details.text;
  const where = details.url ? ` at ${details.url}:${(details.lineNumber ?? 0) + 1}` : "";
  return `${description || "evaluation failed"}${where}`;
}

/**
 * 执行页面脚本：await Promise + 按值返回 + JSON 序列化。
 *
 * - `returnByValue` 让 CDP 直接返回 JSON 兼容值；
 * - `undefined` 归一为 `null`，避免传输层丢掉 data 字段；
 * - 无法按值序列化的值（BigInt 等）返回描述文本，不伪造结构。
 */
export async function evaluateScript(
  bus: CommandBus,
  script: string,
  options: EvalOptions = {},
): Promise<Json> {
  const response = await bus.send<EvaluateResponse>(
    "Runtime.evaluate",
    {
      expression: script,
      awaitPromise: options.awaitPromise ?? true,
      returnByValue: options.returnByValue ?? true,
      userGesture: options.userGesture ?? true,
    },
    { timeoutMs: options.timeoutMs, signal: options.signal },
  );
  if (response.exceptionDetails) {
    throw new Error(exceptionText(response.exceptionDetails));
  }
  const result = response.result;
  if (!result || result.type === "undefined") return null;
  if (result.value !== undefined) {
    try {
      // 兜底 JSON 化：保证返回值在 transport 包络中稳定可序列化。
      return JSON.parse(JSON.stringify(result.value)) as Json;
    } catch {
      return String(result.value);
    }
  }
  if (result.unserializableValue !== undefined) return result.unserializableValue;
  return result.description ?? null;
}
