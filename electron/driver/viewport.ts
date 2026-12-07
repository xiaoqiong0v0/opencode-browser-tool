import type { StringMap, ViewportInfo } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";
import { evaluateScript } from "./runtime.js";

/** 视口原语：返回 CSS 像素尺寸与滚动偏移，供 Ops 计算可见中心。 */
export class ElectronViewport {
  constructor(private readonly bus: CommandBus) {}

  async info(): Promise<ViewportInfo> {
    const value = await evaluateScript(
      this.bus,
      "({ width: window.innerWidth, height: window.innerHeight, scrollX: window.scrollX, scrollY: window.scrollY })",
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("viewport query returned an unexpected value");
    }
    const data = value as StringMap;
    return {
      width: Number(data.width) || 0,
      height: Number(data.height) || 0,
      scrollX: Number(data.scrollX) || 0,
      scrollY: Number(data.scrollY) || 0,
    };
  }
}
