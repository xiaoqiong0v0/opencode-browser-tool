import { BrowserWindow, ipcMain } from "electron";

type WindowAction = "minimize" | "maximize" | "unmaximize" | "close";

/** 窗口壳 IPC：只做窗口控制，不承载命令语义。 */
export function registerWindowIpc(): void {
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
}
