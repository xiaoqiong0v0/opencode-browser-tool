import { contextBridge, ipcRenderer, type WebviewTag } from "electron";
import { createOverlayControl } from "./overlay-control.js";
import { createHostShot } from "./host-shot.js";
import { hostPointToPage, pageRectToHost, type GuestOffset, type PageRect } from "./panel-geometry.js";
import {
  NOTICE_CHANNEL,
  PANEL_CHANGED_CHANNEL,
  TAB_HOST_CHANNELS,
  type NoticePayload,
  type PanelChangedPayload,
  type TabHostCreateRequest,
  type TabHostTabRequest,
} from "../shared/ipc.js";
import { PAGE_PARTITION } from "../shared/types.js";
import { recordsSignature } from "../shared/records-signature.js";

type WindowAction = "minimize" | "maximize" | "unmaximize" | "close";
type EventHandler = (payload: unknown) => void;

const PAGE_HOST_ID = "guest";
/**
 * 保底轮询只用于 tab / 下载这两个没有主进程推送的视图，且仅在存在订阅者时启动。
 * 面板/记录状态由主进程 `PANEL_CHANGED_CHANNEL` 事件驱动，不再定时轮询。
 */
const FALLBACK_POLL_MS = 1000;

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
  // 仅做一次初始状态读取（同步面板显隐）；此后由主进程推送事件触发。
  void refreshPanelState();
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
    // 激活标签必须恢复 `<webview>` 自带的 display（flex）；写成 block 会让内部
    // iframe 丢失弹性高度，guest 视口高度一直停在 150px。
    view.style.display = id === tabId ? "" : "none";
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

/** show_notification 的宿主视图提示：覆盖层视图上的 toast（自动淡出）。 */
const NOTICE_VISIBLE_MS = 4000;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
function showNotice(payload: NoticePayload): void {
  const node = document.getElementById("bt-toast");
  if (!node) return;
  node.textContent = payload.message;
  node.setAttribute("data-type", payload.type || "ok");
  node.classList.add("show");
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    node.classList.remove("show");
    noticeTimer = null;
  }, NOTICE_VISIBLE_MS);
}

ipcRenderer.on(NOTICE_CHANNEL, (_event, payload: NoticePayload) => {
  whenHostReady(() => showNotice(payload));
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

/* ------------------------------------------------------------------ */
/* window.bt：UI 只经 Transport 视图 API + 窗口壳 IPC                   */
/* ------------------------------------------------------------------ */

interface ApiConfig {
  port: number;
  token: string;
}

interface PanelStatePayload {
  records: unknown[];
  modes: { annotate: boolean; shot: boolean };
  panel_open: boolean;
}

const listeners = new Map<string, Set<EventHandler>>();
let apiConfig: ApiConfig | null = null;
let fallbackTimer: ReturnType<typeof setInterval> | null = null;
let panelFetchInFlight = false;
let panelFetchQueued = false;
let lastRecordsSignature = "";
let lastModesSignature = "";
let lastTabsSignature = "";
let lastPanelOpen: boolean | null = null;
let panelOpenState = false;
const lastDownloadStates = new Map<string, string>();

async function getApiConfig(): Promise<ApiConfig> {
  const next = (await ipcRenderer.invoke("bt:api-config")) as ApiConfig;
  if (next && next.port > 0) apiConfig = next;
  return apiConfig ?? (next ?? { port: 0, token: "" });
}

async function request(path: string, body?: unknown): Promise<unknown> {
  const config = await getApiConfig();
  if (!config.port) throw new Error("transport is not ready");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.token) headers["x-bt-token"] = config.token;
  const response = await fetch(`http://127.0.0.1:${config.port}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body ?? {}),
  });
  const json = (await response.json()) as { success?: boolean; data?: unknown; error?: string };
  if (!json.success) throw new Error(json.error || `api ${path} failed (HTTP ${response.status})`);
  return json.data;
}

/**
 * 统一事件契约：订阅者收到的永远是 `{ payload }`（与 `frontend/src/bt-api.ts`
 * 的 `btListen` 声明、`panel-ui.ts` 的监听签名一致）。
 *
 * 这里必须包装：若直接把原始 payload 交给 handler，所有 `e.payload` 都会是
 * undefined（theme / toolbar / 面板记录全部静默失效）。
 */
function dispatch(event: string, payload: unknown): void {
  const handlers = listeners.get(event);
  if (!handlers) return;
  for (const handler of [...handlers]) {
    try {
      handler({ payload });
    } catch (error) {
      console.warn(`[bt] listener for ${event} failed:`, error);
    }
  }
}

/** 只有 tab / 下载视图需要保底轮询；其它事件（含 records/annotate）走主进程推送。 */
function hasPollableListeners(): boolean {
  return listeners.has("tabs-changed") || listeners.has("downloads-changed");
}

/** 启动保底轮询：无订阅者直接不启动；订阅者全部取消后由 stopFallbackPolling 停表。 */
function startFallbackPolling(): void {
  if (fallbackTimer || !hasPollableListeners()) return;
  fallbackTimer = setInterval(() => {
    void fallbackTick();
  }, FALLBACK_POLL_MS);
  void fallbackTick();
}

function stopFallbackPolling(): void {
  if (!hasPollableListeners() && fallbackTimer) {
    clearInterval(fallbackTimer);
    fallbackTimer = null;
  }
}

function on(event: string, handler: EventHandler): () => void {
  let handlers = listeners.get(event);
  if (!handlers) {
    handlers = new Set();
    listeners.set(event, handlers);
  }
  handlers.add(handler);
  startFallbackPolling();
  return () => {
    const current = listeners.get(event);
    current?.delete(handler);
    if (current && current.size === 0) listeners.delete(event);
    stopFallbackPolling();
  };
}

interface TabSnapshot {
  tabs: Array<{ id: number; url: string; title: string; icon?: string; errored?: boolean; active: boolean }>;
}

function tabsPayload(data: TabSnapshot, panelOpen: boolean): Record<string, unknown> {
  const tabs = Array.isArray(data?.tabs) ? data.tabs : [];
  const active = tabs.find((tab) => tab.active)?.id ?? 0;
  return {
    tabs: tabs.map((tab) => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      icon: tab.icon ?? "",
      errored: tab.errored === true,
    })),
    active,
    panel_open: panelOpen,
  };
}

/**
 * 拉一次面板状态（records / modes / panel_open）。
 *
 * 只由主进程 `PANEL_CHANGED_CHANNEL` 推送或显式视图 API 触发；并发调用合并为
 * 一次在途请求 + 一次补拉，避免事件密集时堆积。
 */
async function refreshPanelState(): Promise<PanelStatePayload | null> {
  if (panelFetchInFlight) {
    panelFetchQueued = true;
    return null;
  }
  panelFetchInFlight = true;
  try {
    const data = (await request("/api/panel/state")) as PanelStatePayload;
    if (!data) return null;
    const records = Array.isArray(data.records) ? data.records : [];
    // 签名必须覆盖「只改图不换记录集」的变更（shot-save 写回裁剪图、发送标记 sent），
    // 否则面板缩略图/状态不会刷新。与主进程推送判据共用同一实现。
    const signature = recordsSignature(records);
    if (signature !== lastRecordsSignature) {
      lastRecordsSignature = signature;
      dispatch("records-changed", records);
    }
    const modes = data.modes ?? { annotate: false, shot: false };
    const modeSignature = `${modes.annotate === true}:${modes.shot === true}`;
    if (modeSignature !== lastModesSignature) {
      lastModesSignature = modeSignature;
      dispatch("annotate-state", { annotate: modes.annotate === true, shot: modes.shot === true });
    }
    const panelOpen = data.panel_open === true;
    syncPanelDom(panelOpen);
    return { records, modes, panel_open: panelOpen };
  } catch {
    return null;
  } finally {
    panelFetchInFlight = false;
    if (panelFetchQueued) {
      panelFetchQueued = false;
      void refreshPanelState();
    }
  }
}

async function pollTabs(panelOpen: boolean): Promise<void> {
  if (!listeners.has("tabs-changed")) return;
  try {
    const data = (await request("/api/tabs")) as TabSnapshot;
    const payload = tabsPayload(data, panelOpen);
    const signature = JSON.stringify(payload);
    if (signature === lastTabsSignature) return;
    lastTabsSignature = signature;
    dispatch("tabs-changed", payload);
  } catch {
    // 服务未就绪时静默；下一轮重试。
  }
}

async function pollDownloads(): Promise<void> {
  if (!listeners.has("downloads-changed")) return;
  try {
    const data = (await request("/api/downloads")) as {
      groups?: Array<{ items?: Array<{ id?: unknown; filename?: unknown; path?: unknown; state?: unknown }> }>;
    };
    const groups = Array.isArray(data?.groups) ? data.groups : [];
    for (const group of groups) {
      for (const item of Array.isArray(group.items) ? group.items : []) {
        const id = typeof item.id === "string" ? item.id : "";
        const state = typeof item.state === "string" ? item.state : "";
        if (!id || !state) continue;
        if (lastDownloadStates.get(id) === state) continue;
        lastDownloadStates.set(id, state);
        dispatch("downloads-changed", {
          id,
          state,
          ...(typeof item.filename === "string" ? { filename: item.filename } : {}),
          ...(typeof item.path === "string" ? { path: item.path } : {}),
        });
      }
    }
  } catch {
    // 下载接口不可用时不影响其它视图。
  }
}

function syncPanelDom(open: boolean): void {
  panelOpenState = open;
  if (lastPanelOpen === open) return;
  lastPanelOpen = open;
  const panel = document.getElementById("bt-panel");
  if (!panel) return;
  panel.classList.toggle("open", open);
  panel.setAttribute("aria-hidden", open ? "false" : "true");
}

async function fallbackTick(): Promise<void> {
  await pollTabs(panelOpenState);
  await pollDownloads();
}

ipcRenderer.on(PANEL_CHANGED_CHANNEL, (_event, payload: PanelChangedPayload | undefined) => {
  if (typeof payload?.panel_open === "boolean") syncPanelDom(payload.panel_open);
  if (listeners.has("records-changed") || listeners.has("annotate-state")) {
    void refreshPanelState();
  }
});

function isMaximized(): Promise<boolean> {
  return ipcRenderer.invoke("window:is-maximized") as Promise<boolean>;
}

const btWindow = {
  minimize: () => windowControl("minimize"),
  maximize: () => windowControl("maximize"),
  unmaximize: () => windowControl("unmaximize"),
  close: () => windowControl("close"),
  toggleMaximize: async () => {
    const max = await isMaximized();
    return windowControl(max ? "unmaximize" : "maximize");
  },
  isMaximized,
  onResized: (handler: () => void): Promise<() => void> => {
    let last: boolean | null = null;
    const timer = setInterval(() => {
      void isMaximized()
        .then((max) => {
          if (last !== null && last !== max) handler();
          last = max;
        })
        .catch(() => {});
    }, 500);
    return Promise.resolve(() => clearInterval(timer));
  },
};

async function tabIndexById(id: number): Promise<number> {
  const data = (await request("/api/tabs")) as TabSnapshot;
  const index = (Array.isArray(data?.tabs) ? data.tabs : []).findIndex((tab) => tab.id === id);
  if (index < 0) throw new Error(`tab not found: ${id}`);
  return index;
}

async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  switch (command) {
    case "api_token":
      return (await getApiConfig()).token as unknown as T;
    case "panel_service_port":
      return (await getApiConfig()).port as unknown as T;
    case "panel_records":
      return (await request("/api/annotate/records", { includeImages: true })) as T;
    case "panel_mode":
      return (await request("/api/annotate/state")) as T;
    case "panel_set_note":
      return (await request("/api/annotate/note", { index: args.index, note: args.note })) as T;
    case "panel_delete_record":
      await request("/api/annotate/delete", { index: args.index });
      return true as unknown as T;
    case "panel_clear_records":
      return ((await request("/api/annotate/clear")) as { count: number }).count as unknown as T;
    case "panel_cmd":
      return (await request("/api/panel/cmd", { cmd: args.cmd })) as T;
    case "panel_show_downloads":
      await request("/api/panel/cmd", { cmd: "show-downloads" });
      dispatch("downloads-view-requested", {});
      return true as unknown as T;
    case "panel_set_theme":
      dispatch("theme-changed", args.theme);
      return true as unknown as T;
    case "panel_open_download_dir": {
      let target = typeof args.path === "string" ? args.path.trim() : "";
      if (!target) {
        const info = (await request("/api/download-dir", {})) as { dir?: unknown };
        target = typeof info?.dir === "string" ? info.dir : "";
      }
      if (!target) throw new Error("download directory is not available");
      return (await ipcRenderer.invoke("bt:open-dir", target)) as T;
    }
    case "toolbar_state": {
      const config = await getApiConfig();
      if (!config.port) throw new Error("transport is not ready");
      const panel = await refreshPanelState();
      const data = (await request("/api/tabs")) as TabSnapshot;
      return tabsPayload(data, panel?.panel_open ?? panelOpenState) as T;
    }
    case "toolbar_navigate":
      return (await request("/api/navigate", { url: args.url })) as T;
    case "toolbar_new_tab":
      return (await request("/api/tabs/new", { url: args.url || "about:blank" })) as T;
    case "toolbar_switch_tab":
      return (await request("/api/tabs/switch", { index: await tabIndexById(Number(args.id)) })) as T;
    case "toolbar_close_tab":
      return (await request("/api/tabs/close", { index: await tabIndexById(Number(args.id)) })) as T;
    case "toolbar_go_back":
      return (await request("/api/go-back")) as T;
    case "toolbar_go_forward":
      return (await request("/api/go-forward")) as T;
    case "toolbar_reload":
      return (await request("/api/reload")) as T;
    case "toolbar_toggle_panel":
      return ((await request("/api/panel/cmd", { cmd: "toggle" })) as { panel_open: boolean }).panel_open as unknown as T;
    case "toolbar_close_panel":
      await request("/api/panel/cmd", { cmd: "close" });
      return undefined as T;
    default:
      throw new Error(`unsupported command: ${command}`);
  }
}

function emit(event: string, payload?: unknown): Promise<void> {
  if (event === "overlay-input") {
    return request("/api/overlay/notify", payload ?? {}).then(() => undefined);
  }
  dispatch(event, payload);
  return Promise.resolve();
}

/* ------------------------------------------------------------------ */
/* 宿主覆盖层：批注模式（遮罩 / 悬停高亮 / 点击取元素 / 取消）           */
/* ------------------------------------------------------------------ */

const HIGHLIGHT_ID = "bt-annotate-highlight";
let annotateActive = false;
let lastHoverAt = 0;

/**
 * `#guest` 相对宿主窗口的偏移（运行时取，不写死工具栏高度）。
 *
 * 宿主页工具栏在顶部占位，`#guest` 因此有非零 top/left；覆盖层是 fixed 全窗口，
 * 两者坐标系不同，所有鼠标/矩形换算都必须带上这个偏移。
 */
function guestOffset(): GuestOffset {
  const rect = hostContainer()?.getBoundingClientRect();
  return { left: rect?.left ?? 0, top: rect?.top ?? 0 };
}

function ensureHighlight(): HTMLDivElement {
  const existing = document.getElementById(HIGHLIGHT_ID) as HTMLDivElement | null;
  if (existing) return existing;
  const node = document.createElement("div");
  node.id = HIGHLIGHT_ID;
  node.style.cssText = [
    "position:fixed",
    "z-index:41",
    "pointer-events:none",
    "border:2px solid #ffc107",
    "background:rgba(255,193,7,0.18)",
    "border-radius:2px",
    "display:none",
  ].join(";");
  document.body.appendChild(node);
  return node;
}

function clearHighlight(): void {
  const node = document.getElementById(HIGHLIGHT_ID) as HTMLDivElement | null;
  if (node) node.style.display = "none";
}

/** 页面返回的矩形是页面坐标；绘制在 fixed 覆盖层上必须先加回 guest 偏移。 */
function drawHighlight(rect: unknown): void {
  if (!Array.isArray(rect) || rect.length !== 4) {
    clearHighlight();
    return;
  }
  const pageRect = rect.map((item) => Number(item)) as PageRect;
  if (pageRect.some((item) => !Number.isFinite(item))) {
    clearHighlight();
    return;
  }
  const box = pageRectToHost(pageRect, guestOffset());
  const node = ensureHighlight();
  node.style.left = `${box.left}px`;
  node.style.top = `${box.top}px`;
  node.style.width = `${box.width}px`;
  node.style.height = `${box.height}px`;
  node.style.display = "block";
}

function setOverlayActive(active: boolean): void {
  const node = document.getElementById("bt-overlay");
  node?.classList.toggle("active", active);
  node?.setAttribute("aria-hidden", active ? "false" : "true");
}

function setAnnotateActive(active: boolean): void {
  annotateActive = active;
  if (!active) clearHighlight();
}

const hostShot = createHostShot({
  request: (path, body) => request(path, body),
  notify: (message, type) => showNotice({ message, type }),
  guestOffset,
});

function installOverlayAnnotate(): void {
  on("annotate-state", (event) => {
    const state = (event as { payload?: { annotate?: unknown; shot?: unknown } | null }).payload;
    const annotate = state?.annotate === true;
    const shot = state?.shot === true;
    setAnnotateActive(annotate);
    // 批注与截图互斥：进入截图模式时批注高亮必须收起，反之亦然。
    hostShot.setActive(shot);
    // 覆盖层在任一拦截模式激活（截图模式需要宿主选区框与鼠标拦截）。
    setOverlayActive(annotate || shot);
  });

  window.addEventListener("mousemove", (event) => {
    if (!annotateActive) return;
    const now = Date.now();
    if (now - lastHoverAt < 80) return;
    lastHoverAt = now;
    // 宿主坐标 → 页面坐标（减去 guest 偏移）后再做命中测试。
    const point = hostPointToPage({ x: event.clientX, y: event.clientY }, guestOffset());
    void request("/api/overlay/notify", { type: "move", x: point.x, y: point.y })
      .then((data) => drawHighlight((data as { hit?: { rect?: unknown } } | null)?.hit?.rect))
      .catch(() => clearHighlight());
  });

  window.addEventListener("click", (event) => {
    if (!annotateActive) return;
    const point = hostPointToPage({ x: event.clientX, y: event.clientY }, guestOffset());
    void request("/api/overlay/notify", { type: "click", x: point.x, y: point.y })
      .then((data) => {
        const raw = data as { record?: { index?: unknown } } | null;
        const index = Number(raw?.record?.index);
        if (Number.isInteger(index)) showNotice({ message: `已添加批注 #${index}`, type: "ok" });
      })
      .catch((error) => showNotice({ message: String(error), type: "err" }));
  });

  window.addEventListener("contextmenu", (event) => {
    if (!annotateActive && !hostShot.isActive()) return;
    event.preventDefault();
    void request("/api/overlay/mode", { mode: "none" }).catch(() => {});
  });

  window.addEventListener("keydown", (event) => {
    if ((!annotateActive && !hostShot.isActive()) || event.key !== "Escape") return;
    void request("/api/overlay/mode", { mode: "none" }).catch(() => {});
  });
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

contextBridge.exposeInMainWorld("bt", {
  invoke,
  listen: (event: string, handler: EventHandler) => Promise.resolve(on(event, handler)),
  emit,
  window: btWindow,
});

installOverlayAnnotate();
