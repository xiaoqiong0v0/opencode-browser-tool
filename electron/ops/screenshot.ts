import type { Driver, Json } from "../shared/types.js";
import { requireElementRect } from "./selector.js";

/**
 * 截图：无 selector 截整视口；有 selector 截元素完整矩形。
 * `beyondViewport` 按元素完整矩形与视口的真实关系计算，而不是恒为 false。
 */
export async function screenshot(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = typeof args.selector === "string" ? args.selector : "";
  let bytes: Uint8Array;
  const meta: Record<string, unknown> = {};
  if (selector) {
    const fullRect = await requireElementRect(driver, selector, timeoutMs, signal);
    const viewport = await driver.target().viewport.info();
    const beyondViewport =
      fullRect.x < 0 ||
      fullRect.y < 0 ||
      fullRect.x + fullRect.width > viewport.width ||
      fullRect.y + fullRect.height > viewport.height;
    meta.beyondViewport = beyondViewport;
    bytes = await driver.target().screenshot({ clip: fullRect, beyondViewport, timeoutMs, signal });
  } else {
    bytes = await driver.target().screenshot({ timeoutMs, signal });
  }
  const base64 = Buffer.from(bytes).toString("base64");
  return {
    base64,
    mime: "image/png",
    ...(meta as Record<string, Json>),
  };
}
