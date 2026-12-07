import type { Driver, Json } from "../shared/types.js";
import { requireVisibleCenter } from "./selector.js";

/** 点击：先确认可见中心，再发按下/抬起；finally 保证释放鼠标按钮。 */
export async function click(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = typeof args.selector === "string" ? args.selector : "";
  const center = await requireVisibleCenter(driver, selector, timeoutMs, true, signal);
  const input = driver.target().input;
  let pressed = false;
  try {
    await input.mouse({ type: "mouseMoved", x: center.x, y: center.y, button: "none", buttons: 0 });
    await input.mouse({
      type: "mousePressed",
      x: center.x,
      y: center.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    pressed = true;
  } finally {
    if (pressed) {
      await input
        .mouse({
          type: "mouseReleased",
          x: center.x,
          y: center.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        })
        .catch(() => {
          // 释放失败不让原始错误被覆盖；按钮清理已尽力。
        });
    }
  }
  return { clicked: true, x: center.x, y: center.y };
}
