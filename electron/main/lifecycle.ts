import type { App, BrowserWindow } from "electron";
import type { Driver, LoggerLike, StatusPayload } from "../shared/types.js";
import type { RouteResult } from "../transport/router.js";

export interface LifecycleDeps {
  app: App;
  logger: LoggerLike;
  title: string;
  getWindow(): BrowserWindow | null;
  getDriver(): Driver | null;
  getPort(): number;
  /** 初始建窗/Driver 失败原因；用于 /api/status 如实反映启动错误。 */
  getStartupError?(): string | null;
  /** 关闭/退出前强制落盘下载历史（插件从不调 /api/close-session）。 */
  flushDownloads?(): void;
  stopTransport(): Promise<void>;
}

/** 关闭状态机：标记关闭 → 停接新请求 → 停 Transport → 关窗 → quit。 */
export class Lifecycle {
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(private readonly deps: LifecycleDeps) {}

  async status(): Promise<StatusPayload> {
    const driver = this.deps.getDriver();
    const win = this.deps.getWindow();
    const startupError = this.deps.getStartupError?.() ?? null;
    const tabs = driver && driver.isReady() ? driver.tabs.list() : [];
    const active = tabs.find((tab) => tab.active);
    return {
      open: !!driver && !!win && !win.isDestroyed(),
      url: active?.url ?? "about:blank",
      ready: !!driver && driver.isReady(),
      port: this.deps.getPort(),
      title: win && !win.isDestroyed() ? win.getTitle() : this.deps.title,
      tabs: tabs.length,
      installing: {},
      ...(startupError ? { error: startupError } : {}),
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
      try {
        this.deps.flushDownloads?.();
      } catch (error) {
        this.deps.logger.warn("flush downloads failed", error);
      }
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
