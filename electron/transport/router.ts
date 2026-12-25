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
  /** 唯一开窗入口：已开则聚焦，关闭后重开。 */
  openWindow(): Promise<unknown>;
  closeSession(): Promise<unknown>;
  setNotifyUrl(body: Record<string, unknown>): Promise<unknown>;
  execute(command: OpsCommand, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** 视图 API：批注/面板/覆盖层（只暴露视图状态与动作，不转发任意命令）。 */
  annotateToggle(): Promise<unknown>;
  annotateState(): Promise<unknown>;
  annotateRecords(body: Record<string, unknown>): Promise<unknown>;
  annotateNote(body: Record<string, unknown>): Promise<unknown>;
  annotateDelete(body: Record<string, unknown>): Promise<unknown>;
  annotateClear(): Promise<unknown>;
  annotateSend(): Promise<unknown>;
  annotateConsumeSent(): Promise<unknown>;
  panelState(): Promise<unknown>;
  panelCmd(body: Record<string, unknown>): Promise<unknown>;
  overlayMode(body: Record<string, unknown>): Promise<unknown>;
  overlayState(): Promise<unknown>;
  overlayNotify(body: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

/** 路径 → Ops 命令；P1 六条 + P2 第一批十六条 + P2 第二批十三条。 */
const COMMAND_ROUTES: Record<string, OpsCommand> = {
  "/api/navigate": "navigate",
  "/api/screenshot": "screenshot",
  "/api/evaluate": "evaluate",
  "/api/click": "click",
  "/api/visible-text": "visible-text",
  "/api/console-logs": "console-logs",
  "/api/fill": "fill",
  "/api/clear": "clear",
  "/api/select": "select",
  "/api/hover": "hover",
  "/api/drag": "drag",
  "/api/touch": "touch",
  "/api/tap": "tap",
  "/api/swipe": "swipe",
  "/api/press-key": "press-key",
  "/api/type": "type",
  "/api/scroll": "scroll",
  "/api/scroll-to-element": "scroll-to-element",
  "/api/element-state": "element-state",
  "/api/dropdown-options": "dropdown-options",
  "/api/iframe-click": "iframe-click",
  "/api/iframe-fill": "iframe-fill",
  "/api/visible-html": "visible-html",
  "/api/upload-file": "upload-file",
  "/api/accessibility": "accessibility",
  "/api/wait-for-selector": "wait-for-selector",
  // P2 第二批：标签 / 流 / 下载 / 导航
  "/api/tabs": "tabs",
  "/api/tabs/new": "tabs-new",
  "/api/tabs/switch": "tabs-switch",
  "/api/tabs/close": "tabs-close",
  "/api/click-switch-tab": "click-switch-tab",
  "/api/network-logs": "network-logs",
  "/api/expect-response": "expect-response",
  "/api/assert-response": "assert-response",
  "/api/downloads": "downloads",
  "/api/download-dir": "download-dir",
  "/api/go-back": "go-back",
  "/api/go-forward": "go-forward",
  "/api/reload": "reload",
  "/api/stop": "stop",
  // P2 第三批 A：窗口 / 设备 / 注入 / 媒体
  "/api/resize": "resize",
  "/api/device": "set-device",
  "/api/device/list": "set-device",
  "/api/user-agent": "custom-user-agent",
  "/api/devtools": "devtools",
  "/api/notify": "show-notification",
  "/api/inject/rules": "inject",
  "/api/inject/test": "inject",
  "/api/media/audio": "fake-audio",
  "/api/media/video": "fake-video",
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
  if (pathname === "/api/open_window") {
    return { data: await context.openWindow() };
  }
  if (pathname === "/api/close-session") {
    return { data: await context.closeSession() };
  }
  if (pathname === "/api/notify-url") {
    return { data: await context.setNotifyUrl(asObject(body)) };
  }
  // 视图 API：面板 / 覆盖层 / 批注记录
  if (pathname === "/api/annotate/toggle") return { data: await context.annotateToggle() };
  if (pathname === "/api/annotate/state") return { data: await context.annotateState() };
  if (pathname === "/api/annotate/records") return { data: await context.annotateRecords(asObject(body)) };
  if (pathname === "/api/annotate/note") return { data: await context.annotateNote(asObject(body)) };
  if (pathname === "/api/annotate/delete") return { data: await context.annotateDelete(asObject(body)) };
  if (pathname === "/api/annotate/clear") return { data: await context.annotateClear() };
  if (pathname === "/api/annotate/send") return { data: await context.annotateSend() };
  if (pathname === "/api/annotate/consume-sent") return { data: await context.annotateConsumeSent() };
  if (pathname === "/api/panel/state") return { data: await context.panelState() };
  if (pathname === "/api/panel/cmd") return { data: await context.panelCmd(asObject(body)) };
  if (pathname === "/api/overlay/mode") return { data: await context.overlayMode(asObject(body)) };
  if (pathname === "/api/overlay/state") return { data: await context.overlayState() };
  if (pathname === "/api/overlay/notify") {
    return { data: await context.overlayNotify(asObject(body), signal) };
  }
  const command = COMMAND_ROUTES[pathname];
  if (command) {
    return { data: await context.execute(command, asObject(body), signal) };
  }
  throw new AppError("not_found", `not found: ${pathname}`, 404);
}
