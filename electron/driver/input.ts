import type { KeyEventInput, MouseEventInput, StringMap } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";

/** 鼠标/文本输入：只封装 CDP 原语，不做命中测试或坐标语义。 */
export class ElectronInput {
  constructor(private readonly bus: CommandBus) {}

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

  async insertText(text: string): Promise<void> {
    await this.bus.send("Input.insertText", { text });
  }

  async key(event: KeyEventInput): Promise<void> {
    const params: StringMap = {
      type: event.type,
      modifiers: event.modifiers ?? 0,
    };
    if (event.key !== undefined) params.key = event.key;
    if (event.code !== undefined) params.code = event.code;
    if (event.text !== undefined) params.text = event.text;
    if (event.windowsVirtualKeyCode !== undefined) {
      params.windowsVirtualKeyCode = event.windowsVirtualKeyCode;
    }
    if (event.nativeVirtualKeyCode !== undefined) {
      params.nativeVirtualKeyCode = event.nativeVirtualKeyCode;
    }
    await this.bus.send("Input.dispatchKeyEvent", params);
  }
}
