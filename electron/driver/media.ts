import { session } from "electron";
import type { CommandBus } from "./cdp.js";
import { PAGE_PARTITION } from "../shared/types.js";
import type { DeviceApplyResult, DevicePreset, MediaDriver, ResizeResult } from "../shared/types.js";

/** 「默认」预设的特殊名（CLI 传此名 → 清空覆盖）。 */
export const DEFAULT_DEVICE_NAME = "__default__";
/** 默认内容区尺寸（逻辑像素），与 1.x 同口径。 */
export const DEFAULT_CONTENT_W = 1100;
export const DEFAULT_CONTENT_H = 628;

/** 内置设备预设：内容区（视口）尺寸 + UA（与 1.x 同口径，不含 DPR/触摸模拟）。 */
export const DEVICE_PRESETS: readonly DevicePreset[] = [
  { name: "desktop-720p", width: 1024, height: 720, ua: null },
  { name: "desktop-1080p", width: 1920, height: 1080, ua: null },
  { name: "desktop-900p", width: 1440, height: 900, ua: null },
  {
    name: "ipad-pro-11",
    width: 834,
    height: 1194,
    ua: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
  {
    name: "ipad-10",
    width: 820,
    height: 1180,
    ua: "Mozilla/5.0 (iPad; CPU OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1",
  },
  {
    name: "ipad-mini-6",
    width: 744,
    height: 1133,
    ua: "Mozilla/5.0 (iPad; CPU OS 15_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iphone-15-pro",
    width: 393,
    height: 852,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iphone-14",
    width: 390,
    height: 844,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 16_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iphone-13",
    width: 390,
    height: 844,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 15_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iphone-12",
    width: 390,
    height: 844,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 14_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.1 Mobile/15E148 Safari/604.1",
  },
  {
    name: "iphone-se",
    width: 375,
    height: 667,
    ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 15_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Mobile/15E148 Safari/604.1",
  },
  {
    name: "pixel-7",
    width: 412,
    height: 915,
    ua: "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Mobile Safari/537.36",
  },
  {
    name: "pixel-6",
    width: 411,
    height: 914,
    ua: "Mozilla/5.0 (Linux; Android 13; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Mobile Safari/537.36",
  },
  {
    name: "galaxy-s23",
    width: 360,
    height: 780,
    ua: "Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/111.0.0.0 Mobile Safari/537.36",
  },
];

const DEFAULT_PRESET: DevicePreset = {
  name: DEFAULT_DEVICE_NAME,
  width: DEFAULT_CONTENT_W,
  height: DEFAULT_CONTENT_H,
  ua: null,
};

/** 按名称查找预设（含特殊名「默认」）；未知名返回 null。 */
export function findPreset(name: string): DevicePreset | null {
  if (name === DEFAULT_DEVICE_NAME) return DEFAULT_PRESET;
  return DEVICE_PRESETS.find((preset) => preset.name === name) ?? null;
}

/** 只读预设列表（不含特殊名「默认」，与 1.x `/api/device/list` 一致）。 */
export function listPresets(): DevicePreset[] {
  return DEVICE_PRESETS.map((preset) => ({ ...preset }));
}

/** 设备原语依赖：当前页 CDP 总线（UA）与窗口内容区调整。 */
export interface MediaDriverDeps {
  /** 当前激活页的 CDP 总线。 */
  bus(): CommandBus;
  /** 按内容区尺寸调整宿主窗口（设备预设复用 resize 的口径）。 */
  resize(width: number, height: number): Promise<ResizeResult>;
}

/**
 * 设备/UA 原语：应用设备预设（改窗口内容区尺寸，与 1.x 同语义）与 UA 覆盖。
 *
 * 预设表与 UA 覆盖在 Driver 层；Ops 只按名称调用，不关心窗口/CDP 命令名。
 * 刻意不用 `Emulation.setDeviceMetricsOverride` 做视口模拟：那会让 guest 视口
 * 与 `<webview>` 元素尺寸脱钩，且与 resize 的窗口口径互相覆盖。
 */
export class ElectronMedia implements MediaDriver {
  constructor(private readonly deps: MediaDriverDeps) {}

  presets(): DevicePreset[] {
    return listPresets();
  }

  async applyDevice(name: string): Promise<DeviceApplyResult> {
    const preset = findPreset(name);
    if (!preset) throw new Error(`unknown device: ${name}`);
    // 设备预设 = 窗口内容区改成预设尺寸；返回实际生效值（可能被下限/工作区钳制）。
    const sized = await this.deps.resize(preset.width, preset.height);
    if (preset.ua) await this.setUserAgent(preset.ua);
    else await this.resetUserAgent(this.deps.bus());
    return {
      device: preset.name,
      width: sized.content.w,
      height: sized.content.h,
      content: sized.content,
      window: sized.window,
      ua: preset.ua ?? "(default)",
      uaReset: preset.ua === null,
      screenClamped: sized.screenClamped,
    };
  }

  async setUserAgent(ua: string): Promise<void> {
    await this.deps.bus().send("Network.setUserAgentOverride", { userAgent: ua });
  }

  private async resetUserAgent(bus: CommandBus): Promise<void> {
    // 空串表示撤销覆盖，回到引擎默认 UA。
    await bus.send("Network.setUserAgentOverride", { userAgent: "" });
  }
}

/**
 * 放行摄像头/麦克风权限（与 1.x 只放行媒体类请求同口径）。
 * 每个 page session 只需注册一次；失败只影响媒体能力，不阻断启动。
 */
export function allowMediaPermissions(): void {
  try {
    session.fromPartition(PAGE_PARTITION).setPermissionRequestHandler((_contents, permission, callback) => {
      callback(permission === "media");
    });
  } catch {
    // 非主进程/测试环境或 session 尚不可用时忽略。
  }
}
