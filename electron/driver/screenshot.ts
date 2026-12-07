import type { ScreenshotOptions, StringMap } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";

interface LayoutMetrics {
  cssLayoutViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
  cssVisualViewport?: { pageX?: number; pageY?: number; clientWidth?: number; clientHeight?: number };
}

interface CaptureResponse {
  data: string;
}

/** 截图原语：支持整视口与视口坐标 clip（内部换算为文档坐标）。 */
export async function capture(
  bus: CommandBus,
  options: ScreenshotOptions = {},
): Promise<Uint8Array> {
  const params: StringMap = {
    format: options.format ?? "png",
    // webview guest 在部分平台上 fromSurface:true 会卡住；仅在需要越界截图时启用。
    fromSurface: options.beyondViewport === true,
    captureBeyondViewport: options.beyondViewport ?? false,
  };
  if (options.quality !== undefined && options.format === "jpeg") {
    params.quality = options.quality;
  }
  if (options.clip) {
    const metrics = await bus.send<LayoutMetrics>("Page.getLayoutMetrics", {}, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    const viewport = metrics.cssVisualViewport || metrics.cssLayoutViewport;
    const offsetX = viewport?.pageX ?? 0;
    const offsetY = viewport?.pageY ?? 0;
    params.clip = {
      x: options.clip.x + offsetX,
      y: options.clip.y + offsetY,
      width: options.clip.width,
      height: options.clip.height,
      scale: 1,
    };
  }
  const response = await bus.send<CaptureResponse>("Page.captureScreenshot", params, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
  });
  return Buffer.from(response.data, "base64");
}

/** 原生截图：webview guest 上 CDP 截屏可能不产出帧时使用；不支持越界。 */
export async function captureNative(
  contents: import("electron").WebContents,
  options: ScreenshotOptions = {},
): Promise<Uint8Array> {
  const image = await contents.capturePage();
  if (options.format === "jpeg") return image.toJPEG(options.quality ?? 80);
  return image.toPNG();
}
