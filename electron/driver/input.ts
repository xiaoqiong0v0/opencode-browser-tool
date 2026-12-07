import type { WebContents } from "electron";
import type { MouseEventInput, WheelEventInput } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";
import { keyDefinition, keyStrokes } from "./keys.js";

/**
 * 鼠标/滚轮/文本/键盘输入：只封装引擎原语，不做命中测试或坐标语义。
 *
 * 注意（Electron 45 + `<webview>` 实测）：guest 的 CDP `Input.insertText` /
 * `Input.dispatchKeyEvent` 不落到页面（即便 `document.hasFocus()` 为 true、
 * `activeElement` 已指向目标元素），而 `Input.dispatchMouseEvent` 正常。
 * 因此文本与按键改走 Electron 原生 `webContents.insertText` / `sendInputEvent`，
 * 鼠标与滚轮仍走 CDP。
 */
export class ElectronInput {
  constructor(
    private readonly bus: CommandBus,
    private readonly contents: WebContents,
  ) {}

  async mouse(event: MouseEventInput): Promise<void> {
    await this.bus.send("Input.dispatchMouseEvent", {
      type: event.type,
      x: event.x,
      y: event.y,
      button: event.button ?? "none",
      buttons: event.buttons ?? 0,
      clickCount: event.clickCount ?? 0,
      modifiers: event.modifiers ?? 0,
    });
  }

  /** 滚轮：正 deltaY 向下；button=none、buttons=0 表示无按键按下。 */
  async wheel(event: WheelEventInput): Promise<void> {
    await this.bus.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: event.x,
      y: event.y,
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      button: "none",
      buttons: 0,
      clickCount: 0,
      modifiers: event.modifiers ?? 0,
    });
  }

  /** 文本插入：落到当前聚焦元素（含同源 iframe 内），并触发 input 事件。 */
  async insertText(text: string): Promise<void> {
    this.assertAlive();
    await this.contents.insertText(text);
  }

  /** 按键名注入一次按下/文本/抬起；无法识别的键名抛错。modifiers 为 CDP 位掩码。 */
  async pressKey(name: string, modifiers = 0): Promise<void> {
    const definition = keyDefinition(name);
    if (!definition) throw new Error(`unsupported key: ${name}`);
    this.assertAlive();
    for (const stroke of keyStrokes(definition, modifiers)) {
      this.contents.sendInputEvent(stroke);
    }
  }

  /** 渲染进程已销毁时明确报错，避免静默丢弃输入。 */
  private assertAlive(): void {
    if (this.contents.isDestroyed()) throw new Error("page webContents is destroyed");
  }
}
