import type { Driver, Json } from "../shared/types.js";

/** evaluate：脚本结果原样作为 data；await Promise 与 JSON 序列化由 Driver 保证。 */
export async function evaluate(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const script = typeof args.script === "string" ? args.script : "";
  if (!script.trim()) throw new Error("script is required");
  return driver.target().evaluate(script, {
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
    timeoutMs,
    signal,
  });
}
