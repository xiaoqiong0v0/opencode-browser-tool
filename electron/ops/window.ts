import type { Driver, Json } from "../shared/types.js";

/** 解析一维尺寸：缺省视为 0（由 Driver 钳到下限）；非法值明确报错。 */
function dimension(value: unknown, name: string): number {
  if (value === undefined || value === null || value === "") return 0;
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${String(value)}`);
  }
  return Math.floor(raw);
}

/**
 * resize：宽高为内容区（视口）尺寸，下限 360×360 由 Driver 钳制。
 * 返回实际内容区/窗口尺寸与 clamped/screenClamped（与 1.x 同字段）。
 */
export async function resize(
  driver: Driver,
  args: Record<string, unknown>,
  _timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const width = dimension(args.width, "width");
  const height = dimension(args.height, "height");
  const result = await driver.window.resize(width, height, { signal });
  return {
    resized: true,
    content: result.content,
    window: result.window,
    clamped: result.clamped,
    screenClamped: result.screenClamped,
  } as unknown as Json;
}

/** devtools：open/close/toggle；未知动作明确报错。 */
export async function devtools(driver: Driver, args: Record<string, unknown>): Promise<Json> {
  const raw = typeof args.action === "string" ? args.action.trim().toLowerCase() : "toggle";
  const action = raw || "toggle";
  if (action !== "open" && action !== "close" && action !== "toggle") {
    throw new Error(`unknown action: ${raw} (open/close/toggle)`);
  }
  const result = await driver.window.devtools(action);
  return { open: result.open, supported: result.supported } as unknown as Json;
}

/** show_notification：向宿主视图投递一条提示（message 必填，type 缺省 ok）。 */
export async function showNotification(driver: Driver, args: Record<string, unknown>): Promise<Json> {
  const message = typeof args.message === "string" ? args.message : "";
  if (!message.trim()) throw new Error("message is required");
  const type = typeof args.type === "string" && args.type.trim() ? args.type.trim() : "ok";
  await driver.window.notice(message, type);
  return { notified: true };
}
