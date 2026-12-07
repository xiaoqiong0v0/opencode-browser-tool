import type { WebContents } from "electron";
import type { Driver, LoggerLike, TargetDriver } from "../shared/types.js";
import { CommandBus } from "./cdp.js";
import { ElectronEventSource } from "./events.js";
import { ElectronTarget } from "./target.js";

/** 真实 Driver：持有页面 WebContents 的调试器通道与原生输入句柄。 */
class ElectronDriver implements Driver {
  readonly events: ElectronEventSource;
  private targetRef: TargetDriver | null = null;
  private closed = false;

  constructor(
    private readonly bus: CommandBus,
    events: ElectronEventSource,
    private readonly logger: LoggerLike,
    private readonly contents: WebContents,
  ) {
    this.events = events;
  }

  target(): TargetDriver {
    if (this.closed) throw new Error("driver is closed");
    if (!this.targetRef) this.targetRef = new ElectronTarget(this.bus, this.contents);
    return this.targetRef;
  }

  isReady(): boolean {
    return !this.closed && this.bus.isReady();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.events.dispose();
    this.bus.detach();
    this.logger.info("driver detached");
  }
}

/**
 * 创建并附加 Driver。附加失败（如 DevTools 已占用调试器）直接抛出，
 * 不做降级；调用方负责给模型明确错误。
 */
export async function createElectronDriver(
  guest: WebContents,
  logger: LoggerLike,
  timeoutMs?: number,
): Promise<Driver> {
  const bus = new CommandBus(guest.debugger, timeoutMs);
  bus.attach();
  const events = new ElectronEventSource(bus);
  try {
    // 文本/按键走原生 webContents 输入，不依赖 CDP 焦点仿真或窗口前台状态。
    await events.enable();
  } catch (error) {
    // 域启用失败时释放调试器句柄，避免会话留在一个半附加状态。
    events.dispose();
    bus.detach();
    throw error;
  }
  logger.info("driver attached to guest page");
  return new ElectronDriver(bus, events, logger, guest);
}
