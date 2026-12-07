import { AppError } from "../shared/errors.js";
import type { OpsCommand } from "../shared/types.js";

export interface RouteResult {
  data: unknown;
  /** 响应写出后执行（如 /api/close 的延迟退出）。 */
  afterReply?: () => void;
}

export interface RouterContext {
  status(): Promise<unknown>;
  close(): Promise<RouteResult>;
  closeSession(): Promise<unknown>;
  setNotifyUrl(body: Record<string, unknown>): Promise<unknown>;
  execute(command: OpsCommand, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** 路径 → Ops 命令；只注册 P1 六条。 */
const COMMAND_ROUTES: Record<string, OpsCommand> = {
  "/api/navigate": "navigate",
  "/api/screenshot": "screenshot",
  "/api/evaluate": "evaluate",
  "/api/click": "click",
  "/api/visible-text": "visible-text",
  "/api/console-logs": "console-logs",
};

function asObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

/**
 * P1 路由器：只认白名单端点，其余一律 NotFound。
 * 不解析 selector、不执行命令语义，只做参数转发。
 */
export async function route(
  context: RouterContext,
  pathname: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<RouteResult> {
  if (pathname === "/api/status") {
    return { data: await context.status() };
  }
  if (pathname === "/api/close") {
    return context.close();
  }
  if (pathname === "/api/close-session") {
    return { data: await context.closeSession() };
  }
  if (pathname === "/api/notify-url") {
    return { data: await context.setNotifyUrl(asObject(body)) };
  }
  const command = COMMAND_ROUTES[pathname];
  if (command) {
    return { data: await context.execute(command, asObject(body), signal) };
  }
  throw new AppError("not_found", `not found: ${pathname}`, 404);
}
