import { contextBridge, ipcRenderer, type WebviewTag } from "electron";
import { createOverlayControl } from "./overlay-control.js";
import {
  TAB_HOST_CHANNELS,
  type TabHostCreateRequest,
  type TabHostTabRequest,
} from "../shared/ipc.js";
import { PAGE_PARTITION } from "../shared/types.js";

type WindowAction = "minimize" | "maximize" | "unmaximize" | "close";

const PAGE_HOST_ID = "guest";

const overlay = createOverlayControl();
const tabs = new Map<number, WebviewTag>();
const queued: Array<() => void> = [];
let hostReady = false;

function hostContainer(): HTMLElement | null {
  return document.getElementById(PAGE_HOST_ID);
}

/** 在 DOM 就绪前先排队，避免主进程早到的指令丢失。 */
function whenHostReady(action: () => void): void {
  if (hostReady) {
    action();
    return;
  }
  queued.push(action);
}

function markHostReady(): void {
  if (hostReady) return;
  hostReady = true;
  while (queued.length > 0) {
    const action = queued.shift();
    try {
      action?.();
    } catch {
      // 单个标签操作失败不得阻塞其它标签。
    }
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", markHostReady, { once: true });
} else {
  markHostReady();
}

/**
 * 新建 `<webview>`：先挂 DOM 再设 src。
 *
 * guest 的 WebContents 由主进程 `did-attach-webview` 捕获（隔离世界下
 * `getWebContentsId()` 不可靠），所以这里只负责 DOM 生命周期。
 */
function createTab(payload: TabHostCreateRequest): void {
  const container = hostContainer();
  if (!container) throw new Error("page host container is missing");
  if (tabs.has(payload.tabId)) return;
  const view = document.createElement("webview") as WebviewTag;
  view.setAttribute("data-bt-tab", String(payload.tabId));
  view.setAttribute("partition", PAGE_PARTITION);
  // 允许 guest 发起 window.open；是否新建窗口由主进程 setWindowOpenHandler 决定。
  view.setAttribute("allowpopups", "true");

  container.appendChild(view);
  view.setAttribute("src", payload.url || "about:blank");
  tabs.set(payload.tabId, view);
}

/** 同一时刻只显示一个标签；其余 `display:none`，webContents 保留。 */
function activateTab(tabId: number): void {
  // 未知 id（晚到/已关闭的 activate）不得把所有 webview 都隐藏掉。
  if (!tabs.has(tabId)) return;
  for (const [id, view] of tabs) {
    view.style.display = id === tabId ? "block" : "none";
  }
}

function closeTab(tabId: number): void {
  const view = tabs.get(tabId);
  if (!view) return;
  tabs.delete(tabId);
  view.remove();
}

ipcRenderer.on(TAB_HOST_CHANNELS.create, (_event, payload: TabHostCreateRequest) => {
  whenHostReady(() => createTab(payload));
});
ipcRenderer.on(TAB_HOST_CHANNELS.activate, (_event, payload: TabHostTabRequest) => {
  whenHostReady(() => activateTab(payload?.tabId));
});
ipcRenderer.on(TAB_HOST_CHANNELS.close, (_event, payload: TabHostTabRequest) => {
  whenHostReady(() => closeTab(payload?.tabId));
});

interface OverlaySelfTest {
  shownHit: boolean;
  hiddenHitGuest: boolean;
  shownPointerEvents: string;
  hiddenPointerEvents: string;
  shownVisible: boolean;
  hiddenVisible: boolean;
}

/** G4 自检：覆盖层显示时命中覆盖层，隐藏时命中页面 webview。 */
function selfTest(): OverlaySelfTest {
  const guest = hostContainer();
  const point = {
    x: Math.floor(window.innerWidth / 2),
    y: Math.floor(window.innerHeight / 2),
  };
  overlay.show();
  const overlayNode = document.getElementById("bt-overlay");
  const shownHit = overlayNode?.contains(document.elementFromPoint(point.x, point.y)) === true;
  const shownPointerEvents = overlayNode ? getComputedStyle(overlayNode).pointerEvents : "";
  const shownVisible = overlay.isVisible();
  overlay.hide();
  const hiddenTarget = document.elementFromPoint(point.x, point.y);
  const hiddenHitGuest = guest !== null && hiddenTarget !== null && guest.contains(hiddenTarget);
  const hiddenPointerEvents = overlayNode ? getComputedStyle(overlayNode).pointerEvents : "";
  const hiddenVisible = overlay.isVisible();
  return { shownHit, hiddenHitGuest, shownPointerEvents, hiddenPointerEvents, shownVisible, hiddenVisible };
}

function windowControl(action: WindowAction): Promise<unknown> {
  return ipcRenderer.invoke("window:control", action);
}

contextBridge.exposeInMainWorld("btHost", {
  overlay,
  selfTest,
  window: {
    minimize: () => windowControl("minimize"),
    maximize: () => windowControl("maximize"),
    unmaximize: () => windowControl("unmaximize"),
    close: () => windowControl("close"),
  },
});
