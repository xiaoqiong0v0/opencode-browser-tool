import { BrowserWindow } from "electron";
import { PAGE_PARTITION } from "../shared/types.js";

export interface HostWindowOptions {
  preloadPath: string;
  title: string;
}

/**
 * 创建单 BrowserWindow 宿主：宿主 UI 走 bt-ui://app。
 *
 * 页面标签由宿主页里的 `<webview>` 承载（driver/tabs.ts 经 IPC 驱动）；覆盖层与
 * 面板是宿主 DOM 的兄弟节点，因此天然叠在页面上方。宿主页只保留一个 `#guest`
 * 容器，具体 webview 由 preload 动态增删。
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
      sandbox: true,
      webviewTag: true,
    },
  });

  win.webContents.on("will-attach-webview", (_event, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    // 与下载采集、宿主页 partition 属性保持一致；否则 will-download 收不到。
    webPreferences.partition = PAGE_PARTITION;
  });

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void win.loadURL("bt-ui://app");
  return win;
}
