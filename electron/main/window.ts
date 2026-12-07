import { BrowserWindow } from "electron";
import { WINDOW_CONTENT_MIN, WINDOW_TOOLBAR_HEIGHT } from "../driver/window.js";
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
    show: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: options.preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      // 宿主页可能被其它窗口遮挡；不让它进入后台节流（否则定时器/轮询也被降速）。
      backgroundThrottling: false,
    },
  });

  // 最小尺寸按窗口外框换算：内容区 360×360 + 工具栏 72，再加上窗口边框开销。
  const [outerW, outerH] = win.getSize();
  const [contentW, contentH] = win.getContentSize();
  if (contentW > 0 && contentH > 0) {
    const frameW = Math.max(0, outerW - contentW);
    const frameH = Math.max(0, outerH - contentH);
    win.setMinimumSize(
      WINDOW_CONTENT_MIN + frameW,
      WINDOW_CONTENT_MIN + WINDOW_TOOLBAR_HEIGHT + frameH,
    );
  } else {
    win.setMinimumSize(WINDOW_CONTENT_MIN, WINDOW_CONTENT_MIN + WINDOW_TOOLBAR_HEIGHT);
  }

  win.webContents.on("will-attach-webview", (_event, webPreferences) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    // 页面可能被遮挡：保持可见态调度，避免后台节流改变页面行为（定时器/动画/输入）。
    webPreferences.backgroundThrottling = false;
    // 与下载采集、宿主页 partition 属性保持一致；否则 will-download 收不到。
    webPreferences.partition = PAGE_PARTITION;
  });

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void win.loadURL("bt-ui://app");
  return win;
}
