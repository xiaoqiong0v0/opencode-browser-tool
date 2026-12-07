import { timingSafeEqual } from "crypto";
import type { IncomingHttpHeaders } from "http";

/** 只允许宿主 UI 自己的两个精确 origin；永不放通配。 */
const ALLOWED_ORIGINS = new Set(["bt-ui://app", "bt-ui://overlay"]);

/** 精确豁免路径：2.0 已无页面注入回传端点，P1 归零。 */
const EXEMPT_PATHS = new Set<string>();

export type AuthResult =
  | { ok: true; origin: string | null; preflight: boolean }
  | { ok: false; status: 401 | 403 | 405; code: string; error: string; origin: string | null };

/** 常量时间比较令牌；长度不同直接失败，不回显期望值。 */
function tokenMatches(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** CORS 头：只对白名单 origin 回显。 */
export function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-bt-token",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

/**
 * 鉴权顺序固定：精确豁免 → Origin 白名单 → OPTIONS 预检 → 令牌 → body 解析（body 在 server 层）。
 */
export function authorize(
  pathname: string,
  method: string | undefined,
  headers: IncomingHttpHeaders,
  expectedToken: string,
): AuthResult {
  const rawOrigin = typeof headers.origin === "string" ? headers.origin : null;
  if (EXEMPT_PATHS.has(pathname)) {
    return { ok: true, origin: rawOrigin, preflight: false };
  }
  if (rawOrigin && !ALLOWED_ORIGINS.has(rawOrigin)) {
    return { ok: false, status: 403, code: "forbidden_origin", error: "origin not allowed", origin: rawOrigin };
  }
  if ((method ?? "").toUpperCase() === "OPTIONS") {
    return { ok: true, origin: rawOrigin, preflight: true };
  }
  if (!tokenMatches(typeof headers["x-bt-token"] === "string" ? headers["x-bt-token"] : undefined, expectedToken)) {
    return { ok: false, status: 401, code: "unauthorized", error: "invalid or missing token", origin: rawOrigin };
  }
  return { ok: true, origin: rawOrigin, preflight: false };
}
