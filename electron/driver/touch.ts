import type { DragOptions, TouchDriver, TouchEventType, TouchPointInput } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";

/** 同时触摸点数上限（与 1.16 一致）。 */
export const MAX_TOUCH_POINTS = 5;

/** 主 frame 导航事件参数（只需判断父子关系，用于仿真失效）。 */
interface FrameNavigatedParams {
  frame?: { parentId?: string };
}

/**
 * 触摸原语：`Emulation.setTouchEmulationEnabled` 每页只开启一次（幂等），
 * 主 frame 导航后失效，下次触摸重新开启；只封装 `Input.dispatchTouchEvent`。
 */
export class ElectronTouch implements TouchDriver {
  private enabled = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly bus: CommandBus) {
    this.unsubscribe = bus.onMessage((method, params) => {
      if (method !== "Page.frameNavigated") return;
      const frame = (params as FrameNavigatedParams | undefined)?.frame;
      if (frame && !frame.parentId) this.enabled = false;
    });
  }

  async dispatch(type: TouchEventType, points: TouchPointInput[], opts: DragOptions = {}): Promise<void> {
    await this.ensureEnabled(opts);
    await this.bus.send(
      "Input.dispatchTouchEvent",
      {
        type,
        touchPoints: points.map((point) => ({
          x: point.x,
          y: point.y,
          radiusX: point.radius ?? 1,
          radiusY: point.radius ?? 1,
          force: point.force ?? 1,
          id: point.id,
        })),
      },
      opts,
    );
  }

  invalidate(): void {
    this.enabled = false;
  }

  /** 测试/关页清理：解除导航订阅。 */
  dispose(): void {
    this.unsubscribe();
  }

  private async ensureEnabled(opts: DragOptions): Promise<void> {
    if (this.enabled) return;
    await this.bus.send(
      "Emulation.setTouchEmulationEnabled",
      { enabled: true, maxTouchPoints: MAX_TOUCH_POINTS },
      opts,
    );
    this.enabled = true;
  }
}
