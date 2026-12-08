import type { DragDriver, DragOptions, Json } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";

/** `Input.dragIntercepted` 事件参数（Chromium Input 域）。 */
interface DragInterceptedParams {
  data?: Json;
}

interface Waiter {
  resolve: (data: Json) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

function isObject(value: Json | undefined): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 拦截式 HTML5 拖拽的原语层。
 *
 * 时序（与 1.16 一致）：`setIntercept(true)` **先建立事件订阅**再开启拦截，
 * 这样 `Input.dragIntercepted` 不会早于订阅丢失；事件数据暂存，Ops 可在鼠标
 * 小位移之后调用 `waitForIntercepted` 取回。`drop` 是协议里的真实类型名。
 */
export class ElectronDrag implements DragDriver {
  private unsubscribe: (() => void) | null = null;
  private buffered: Json | null = null;
  private readonly waiters = new Set<Waiter>();

  constructor(private readonly bus: CommandBus) {}

  async setIntercept(enabled: boolean, opts: DragOptions = {}): Promise<void> {
    if (enabled) {
      this.ensureSubscribed();
      this.buffered = null;
    }
    await this.bus.send("Input.setInterceptDrags", { enabled }, opts);
    if (!enabled) this.reset();
  }

  waitForIntercepted(timeoutMs: number, signal?: AbortSignal): Promise<Json> {
    this.ensureSubscribed();
    if (this.buffered !== null) {
      const data = this.buffered;
      this.buffered = null;
      return Promise.resolve(data);
    }
    if (signal?.aborted) return Promise.reject(new Error("drag: canceled while waiting for dragIntercepted"));
    const budget = timeoutMs > 0 ? timeoutMs : 1;
    return new Promise<Json>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        signal,
        timer: setTimeout(() => {
          this.settle(waiter, new Error("drag: not started (no dragIntercepted event)"));
        }, budget),
      };
      if (signal) {
        waiter.onAbort = () =>
          this.settle(waiter, new Error("drag: canceled while waiting for dragIntercepted"));
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }

  async dispatch(
    type: "dragEnter" | "dragOver" | "drop",
    x: number,
    y: number,
    data: Json,
    opts: DragOptions = {},
  ): Promise<void> {
    await this.bus.send("Input.dispatchDragEvent", { type, x, y, data }, opts);
  }

  /** 关闭拦截并丢弃未消费/未完成的拦截数据（幂等、不抛错）。 */
  async reset(): Promise<void> {
    this.buffered = null;
    for (const waiter of [...this.waiters]) {
      this.settle(waiter, new Error("drag: dragIntercepted wait aborted"));
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
  }

  private ensureSubscribed(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.bus.onMessage((method, params) => {
      if (method !== "Input.dragIntercepted") return;
      const data = (params as DragInterceptedParams | undefined)?.data;
      if (!isObject(data)) {
        const error = new Error("drag: not started (dragIntercepted missing data)");
        for (const waiter of [...this.waiters]) this.settle(waiter, error);
        return;
      }
      const waiter = this.waiters.values().next().value as Waiter | undefined;
      if (waiter) this.settle(waiter, null, data);
      else this.buffered = data;
    });
  }

  private settle(waiter: Waiter, error: Error | null, data?: Json): void {
    clearTimeout(waiter.timer);
    if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.onAbort);
    this.waiters.delete(waiter);
    if (error) waiter.reject(error);
    else waiter.resolve(data as Json);
  }
}
