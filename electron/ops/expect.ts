import type { Json } from "../shared/types.js";
import type { LogStore } from "./logs.js";

function patternArg(args: Record<string, unknown>): string {
  const raw = args.urlPattern ?? args.url ?? args.id ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * expect_response：只记录匹配起点，不清空 network 流（历史仍可从 network_logs 读）。
 * 返回 `{expected, pattern, since}` 与 1.12+ 契约一致。
 */
export function expectResponse(store: LogStore, args: Record<string, unknown>): Json {
  const pattern = patternArg(args);
  const since = store.markExpect(pattern);
  return { expected: true, pattern, since };
}

function timeoutArg(raw: unknown): number {
  if (raw === undefined || raw === null) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), 60_000);
}

/**
 * assert_response：在 network 缓冲中匹配 URL 子串（最近一条）。
 *
 * - 自带 pattern 时直接用它；没有自带 pattern 时复用 `expect_response` 记录的模式；
 * - 复用模式时只消费这一次：成功或超时后清掉该期望，避免后续无参调用被误判为命中；
 * - 传 `timeout` 时在有界时间内轮询；超时返回 `matched:false` 与明确错误。
 */
export async function assertResponse(
  store: LogStore,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Json> {
  const explicit = patternArg(args);
  const pattern = explicit || store.expectPattern() || "";
  if (!pattern) return { matched: false, error: "no pattern provided" };
  const since = store.expectCursor();
  const timeoutMs = timeoutArg(args.timeout);
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (signal?.aborted) throw new Error("assert_response canceled");
      const hit = store.findNetwork(pattern, since);
      if (hit) return { matched: true, url: hit.url, status: hit.status };
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return { matched: false, error: "no response matched the pattern yet" };
  } finally {
    if (!explicit) store.clearExpect();
  }
}
