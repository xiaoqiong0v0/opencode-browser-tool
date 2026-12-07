import type { WebContents } from "electron";
import { BrowserWindow } from "electron";

export interface HostWindowOptions {
  preloadPath: string;
  title: string;
  onGuest: (guest: WebContents) => void;
}

/**
 * 创建单 BrowserWindow 宿主：宿主 UI 走 bt-ui://app，页面由内嵌 <webview> 承载。
 * 页面 webview 强制 contextIsolation、关闭 nodeIntegration、移除任何 preload。
 */
export function createHostWindow(options: HostWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    title: options.title,
    width: 1280,
    height: 800,
    minWidth: 640,
    minHeight: 480,
    show: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // preload 只用 contextBridge/ipcRenderer，沙箱下仍可用（e2e overlay 自检覆盖）。
      sandbox: true,
      webviewTag: true,
    },
  });

  win.webContents.on("will-attach-webview", (_event, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
  });

  win.webContents.on("did-attach-webview", (_event, guest) => {
    guest.setWindowOpenHandler(() => ({ action: "deny" }));
    options.onGuest(guest);
  });

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void win.loadURL("bt-ui://app");
  return win;
}
