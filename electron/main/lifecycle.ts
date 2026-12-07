import type { App, BrowserWindow, WebContents } from "electron";
import type { Driver, LoggerLike, StatusPayload } from "../shared/types.js";
import type { RouteResult } from "../transport/router.js";

export interface LifecycleDeps {
  app: App;
  logger: LoggerLike;
  title: string;
  getWindow(): BrowserWindow | null;
  getGuest(): WebContents | null;
  getDriver(): Driver | null;
  getPort(): number;
  stopTransport(): Promise<void>;
}

/** 关闭状态机：标记关闭 → 停接新请求 → 停 Transport → 关窗 → quit。 */
export class Lifecycle {
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(private readonly deps: LifecycleDeps) {}

  async status(): Promise<StatusPayload> {
    const guest = this.deps.getGuest();
    const driver = this.deps.getDriver();
    const open = !!guest && !guest.isDestroyed();
    const win = this.deps.getWindow();
    return {
      open,
      url: open ? guest.getURL() : "about:blank",
      ready: open && !!driver && driver.isReady(),
      port: this.deps.getPort(),
      title: win && !win.isDestroyed() ? win.getTitle() : this.deps.title,
      tabs: open ? 1 : 0,
      installing: {},
    };
  }

  /** HTTP 响应写出后再退出，避免 close 的返回被进程退出截断。 */
  close(): RouteResult {
    return { data: { closed: true }, afterReply: () => this.scheduleShutdown() };
  }

  scheduleShutdown(): void {
    if (this.shuttingDown) return;
    setTimeout(() => {
      void this.shutdown();
    }, 30);
  }

  async shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = (async () => {
      await this.deps.stopTransport().catch((error) => {
        this.deps.logger.warn("stop transport failed", error);
      });
      const win = this.deps.getWindow();
      if (win && !win.isDestroyed()) win.destroy();
      this.deps.app.quit();
    })();
    return this.shutdownPromise;
  }
}
