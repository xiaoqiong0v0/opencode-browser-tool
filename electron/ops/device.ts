import type { Driver, Json } from "../shared/types.js";

/**
 * set_device：`--name` 无参时列出预设；给了名称则改窗口内容区 + UA（1.x 语义）。
 * 未知设备明确报错（与 1.x `unknown device: <name>` 同口径）。
 */
export async function setDevice(driver: Driver, args: Record<string, unknown>): Promise<Json> {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) {
    const devices = driver.media.presets().map((preset) => ({
      name: preset.name,
      width: preset.width,
      height: preset.height,
      ua: preset.ua ?? "",
    }));
    return { devices } as unknown as Json;
  }
  const result = await driver.media.applyDevice(name);
  return {
    device: result.device,
    width: result.width,
    height: result.height,
    content: result.content,
    window: result.window,
    ua: result.ua,
    uaReset: result.uaReset,
    screenClamped: result.screenClamped,
  } as unknown as Json;
}

/** custom_user_agent：userAgent 必填；对后续导航生效。 */
export async function customUserAgent(driver: Driver, args: Record<string, unknown>): Promise<Json> {
  const ua = typeof args.userAgent === "string" ? args.userAgent : "";
  if (!ua.trim()) throw new Error("userAgent is required");
  await driver.media.setUserAgent(ua);
  return { set: true, ua };
}
