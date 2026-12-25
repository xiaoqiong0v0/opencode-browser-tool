import { BrowserWindow, ipcMain } from "electron";
import { THEME_CHANNEL } from "../shared/ipc.js";
import { openDirectory } from "../ui/platform/open-dir.js";

type WindowAction = "minimize" | "maximize" | "unmaximize" | "close";

export interface WindowIpcOptions {
  /** 视图 API 配置：端口在 Transport 启动后才确定，读取时取当前值。 */
  getApiConfig?: () => { port: number; token: string };
  /** 「打开下载目录」允许的根目录（当前下载目录 + 历史分组目录）。 */
  getDownloadRoots?: () => string[];
  /** 宿主页上报主题模式（auto/light/dark），由主进程解析实际主题。 */
  onThemeChange?: (mode: unknown) => void;
}

/**
 * 窗口壳 IPC：只做窗口控制与视图配置读取，不承载命令语义。
 *
 * `bt:api-config` 只把本实例端口/令牌交给宿主 preload（面板/覆盖层 fetch `/api/*`
 * 用）；令牌不写 DOM、不进日志。
 */
export function registerWindowIpc(options: WindowIpcOptions = {}): void {
  ipcMain.handle("window:control", (event, action: WindowAction) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { ok: false };
    switch (action) {
      case "minimize":
        win.minimize();
        break;
      case "maximize":
        win.maximize();
        break;
      case "unmaximize":
        win.unmaximize();
        break;
      case "close":
        win.close();
        break;
      default:
        return { ok: false };
    }
    return { ok: true, maximized: win.isMaximized() };
  });

  ipcMain.handle("window:is-maximized", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win ? win.isMaximized() : false;
  });

  ipcMain.handle("bt:api-config", () => options.getApiConfig?.() ?? { port: 0, token: "" });

  // 主题模式：宿主页 preload 在启动与切换主题时上报，主进程据此同步窗口/guest 背景。
  ipcMain.handle(THEME_CHANNEL, (_event, payload: unknown) => {
    const mode =
      payload && typeof payload === "object" ? (payload as { mode?: unknown }).mode : payload;
    options.onThemeChange?.(mode);
    return true;
  });

  // 面板「打开文件夹」：只做系统文件管理器打开，不承载命令语义；路径限制在下载目录内。
  ipcMain.handle("bt:open-dir", (_event, target: unknown) =>
    openDirectory(String(target ?? ""), { allowedRoots: options.getDownloadRoots?.() ?? [] }),
  );
}
