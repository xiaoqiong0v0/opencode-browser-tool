import { contextBridge, ipcRenderer, type WebviewTag } from "electron";
import { createOverlayControl } from "./overlay-control.js";
import {
  hostPointToPage,
  pageRectToHost,
  type GuestOffset,
  type HostRect,
  type PageRect,
} from "./panel-geometry.js";
import {
  NOTICE_CHANNEL,
  PANEL_CHANGED_CHANNEL,
  TAB_HOST_CHANNELS,
  THEME_CHANNEL,
  type NoticePayload,
  type PanelChangedPayload,
  type TabHostCreateRequest,
  type TabHostTabRequest,
  type ThemePayload,
} from "../shared/ipc.js";
import { normalizeThemeMode, type ThemeMode } from "../shared/theme.js";
import { PAGE_PARTITION } from "../shared/types.js";
import { FRAME_MODE } from "../shared/frame-mode.js";
import { recordsSignature } from "../shared/records-signature.js";

type WindowAction = "minimize" | "maximize" | "unmaximize" | "close";
type EventHandler = (payload: unknown) => void;

const PAGE_HOST_ID = "guest";

/** 尽早把窗口边框模式写到 html[data-frame]，供宿主 CSS/前端按模式切换窗口控件。 */
function applyFrameMode(): void {
  const root = document.documentElement;
  if (root) root.dataset.frame = FRAME_MODE;
}
applyFrameMode();
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", applyFrameMode, { once: true });
}

/** 与 frontend/src/lib/theme.ts 共用的持久化键（宿主页同源 localStorage）。 */
const THEME_STORAGE_KEY = "bt-theme";

/** 读取宿主页持久化的主题模式；读不到时回退 auto。 */
function readStoredThemeMode(): ThemeMode {
  try {
    return normalizeThemeMode(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return "auto";
  }
}

/** 通知主进程当前主题模式（auto 由主进程按 nativeTheme.shouldUseDarkColors 解析实际值）。 */
function notifyThemeMode(mode: unknown): void {
  const payload: ThemePayload = { mode: normalizeThemeMode(mode) };
  void ipcRenderer.invoke(THEME_CHANNEL, payload).catch((error) => {
    console.warn("[bt] theme update failed:", error);
  });
}

// 启动即上报已保存主题，主进程据此设置窗口与存量/新建 guest 的背景色。
notifyThemeMode(readStoredThemeMode());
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

let hostObserver: MutationObserver | null = null;
let hostReadyTimer: ReturnType<typeof setTimeout> | null = null;

/** 在宿主 DOM 就绪（React 已挂载 #guest）前先排队，避免主进程早到的指令丢失。 */
function whenHostReady(action: () => void): void {
  if (hostReady) {
    action();
    return;
  }
  queued.push(action);
  tryMarkHostReady();
  observeHostDom();
}

/** 监听 React 挂载：等到 #guest 出现再确认宿主就绪。 */
function observeHostDom(): void {
  if (hostReady || hostObserver) return;
  const target = document.documentElement ?? document;
  hostObserver = new MutationObserver(() => tryMarkHostReady());
  hostObserver.observe(target, { childList: true, subtree: true });
}

function tryMarkHostReady(): void {
  if (hostReady || !hostContainer()) return;
  markHostReady();
}

function markHostReady(): void {
  if (hostReady) return;
  hostReady = true;
  hostObserver?.disconnect();
  hostObserver = null;
  if (hostReadyTimer) {
    clearTimeout(hostReadyTimer);
    hostReadyTimer = null;
  }
  while (queued.length > 0) {
    const action = queued.shift();
    try {
      action?.();
    } catch {
      // 单个标签操作失败不得阻塞其它标签。
    }
  }
  // 仅做一次初始状态读取（同步面板显隐）；此后由主进程推送事件触发。
  bindPanelScrim();
  syncPanelDom(panelOpenState);
  applyOverlayDom();
  void refreshPanelState();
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
  // 加载/导航/标题变化时立即刷新工具栏状态（刷新按钮的加载态、地址栏、标题）。
  const refreshTabs = (): void => {
    if (listeners.has("tabs-changed")) void pollTabs(panelOpenState);
  };
  view.addEventListener("did-start-loading", refreshTabs);
  view.addEventListener("did-stop-loading", refreshTabs);
  view.addEventListener("did-navigate", refreshTabs);
  view.addEventListener("did-navigate-in-page", refreshTabs);
  view.addEventListener("page-title-updated", refreshTabs);
  view.addEventListener("did-fail-load", refreshTabs);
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
let panelOpenState = false;
let overlayMode: "none" | "annotate" | "shot" = "none";
const lastDownloadStates = new Map<string, string>();
/** 首轮轮询只记录已有下载状态,不广播(历史完成项不是「新变化」) */
let downloadsPrimed = false;

/** 首屏可能在 Transport 启动前就发视图 API（端口 0）：有界等待端口就绪。 */
const API_READY_TIMEOUT_MS = 5000;
const API_READY_POLL_MS = 100;

async function getApiConfig(waitUntilReady = false): Promise<ApiConfig> {
  const deadline = Date.now() + API_READY_TIMEOUT_MS;
  for (;;) {
    const next = (await ipcRenderer.invoke("bt:api-config")) as ApiConfig;
    if (next && next.port > 0) {
      apiConfig = next;
      return apiConfig;
    }
    if (!waitUntilReady || Date.now() >= deadline) {
      return apiConfig ?? (next ?? { port: 0, token: "" });
    }
    await new Promise((resolve) => setTimeout(resolve, API_READY_POLL_MS));
  }
}

async function request(path: string, body?: unknown): Promise<unknown> {
  const config = await getApiConfig(true);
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
 * 统一事件契约：订阅者收到的永远是 `{ payload }`（与 `frontend/src/api/bt.ts`
 * 的 `btListen` 声明、前端面板/工具栏/覆盖层的监听签名一致）。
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
  tabs: Array<{ id: number; url: string; title: string; icon?: string; errored?: boolean; loading?: boolean; active: boolean }>;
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
      loading: tab.loading === true,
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
        // 首轮快照里的历史记录不是新事件;后续状态变化才广播给工具栏/面板
        if (!downloadsPrimed) continue;
        dispatch("downloads-changed", {
          id,
          state,
          ...(typeof item.filename === "string" ? { filename: item.filename } : {}),
          ...(typeof item.path === "string" ? { path: item.path } : {}),
        });
      }
    }
    downloadsPrimed = true;
  } catch {
    // 下载接口不可用时不影响其它视图。
  }
}

function syncPanelDom(open: boolean): void {
  panelOpenState = open;
  const panel = document.getElementById("bt-panel");
  if (!panel) return;
  panel.classList.toggle("open", open);
  panel.setAttribute("aria-hidden", open ? "false" : "true");
  // 面板打开时显示左侧半透明模态区；点击它关闭面板（与 1.x 面板遮罩行为一致）。
  const scrim = document.getElementById("bt-scrim");
  if (scrim) {
    scrim.classList.toggle("show", open);
    scrim.setAttribute("aria-hidden", open ? "false" : "true");
  }
}

/** 绑定面板左侧模态区点击 → 关闭面板（只做一次；文档级委托，兼容 React 挂载时机）。 */
let scrimDelegationInstalled = false;
function bindPanelScrim(): void {
  if (scrimDelegationInstalled) return;
  scrimDelegationInstalled = true;
  document.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== "function" || !target.closest("#bt-scrim")) return;
    event.stopPropagation();
    void invoke("toolbar_close_panel")
      .catch(() => {
        // 关闭失败时保持当前状态，等主进程推送纠正。
      })
      .finally(() => syncPanelDom(false));
  });
}

async function fallbackTick(): Promise<void> {
  await pollTabs(panelOpenState);
  await pollDownloads();
}

ipcRenderer.on(PANEL_CHANGED_CHANNEL, (_event, payload: PanelChangedPayload | undefined) => {
  if (typeof payload?.panel_open === "boolean") syncPanelDom(payload.panel_open);
  if (listeners.has("tabs-changed")) void pollTabs(panelOpenState);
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
      return (await getApiConfig(true)).token as unknown as T;
    case "panel_service_port":
      return (await getApiConfig(true)).port as unknown as T;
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
    case "panel_cmd": {
      // 1.x 的 panel_cmd 返回布尔值（toolbar/index 前端按 boolean 消费）；
      // 2.0 ops 返回状态对象，这里按命令归一化，避免前端把对象当真值。
      const cmd = typeof args.cmd === "string" ? args.cmd : "";
      const result = (await request("/api/panel/cmd", { cmd })) as Record<string, unknown> | null;
      if (cmd === "toggle-annotate") return (result?.annotate === true) as unknown as T;
      if (cmd === "toggle-shot") return (result?.shot === true) as unknown as T;
      if (cmd === "shot-now") return (result?.captured === true) as unknown as T;
      if (cmd === "send-all") return (Number(result?.sent ?? 0) > 0) as unknown as T;
      return result as T;
    }
    case "panel_show_downloads":
      await request("/api/panel/cmd", { cmd: "show-downloads" });
      dispatch("downloads-view-requested", {});
      return true as unknown as T;
    case "panel_set_theme":
      notifyThemeMode(args.theme);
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
      const config = await getApiConfig(true);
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
    case "toolbar_stop":
      return (await request("/api/stop")) as T;
    case "toolbar_toggle_panel":
      return ((await request("/api/panel/cmd", { cmd: "toggle" })) as { panel_open: boolean }).panel_open as unknown as T;
    case "toolbar_close_panel":
      await request("/api/panel/cmd", { cmd: "close" });
      return undefined as T;
    default:
      throw new Error(`unsupported command: ${command}`);
  }
}

async function emit(event: string, payload?: unknown): Promise<void> {
  if (event !== "overlay-input") {
    dispatch(event, payload);
    return;
  }
  const raw = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const type = typeof raw.type === "string" ? raw.type : "";
  try {
    const data = await request("/api/overlay/notify", translateOverlayInput(raw));
    handleOverlayResponse(raw, data);
  } catch (error) {
    if (type !== "move") showNotice({ message: String(error), type: "err" });
  }
}

/* ------------------------------------------------------------------ */
/* 宿主覆盖层集成：渲染由 frontend/src/components/Overlay.tsx 负责；这里做 */
/* 坐标换算、HTTP 转发与 bt.listen 事件桥（覆盖层 DOM 在主文档，非激活穿透）。 */
/* ------------------------------------------------------------------ */

let annotateActive = false;
let shotActive = false;
let lastHighlight: HostRect | null = null;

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

function guestBounds(): { left: number; top: number; right: number; bottom: number } {
  const rect = hostContainer()?.getBoundingClientRect();
  if (!rect) return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

/** 把当前覆盖层模式同步到 DOM（active 类 / aria-hidden / data-mode）；DOM 缺失时等宿主就绪再补。 */
function applyOverlayDom(): void {
  const node = document.getElementById("bt-overlay");
  if (!node) return;
  const active = overlayMode !== "none";
  node.classList.toggle("active", active);
  node.setAttribute("aria-hidden", active ? "false" : "true");
  node.setAttribute("data-mode", overlayMode);
}

function toDataUrl(base64: string): string {
  return base64.startsWith("data:") ? base64 : `data:image/png;base64,${base64}`;
}

/** 宿主坐标 → 页面坐标（覆盖层点事件）。 */
function pagePoint(hostX: number, hostY: number): { x: number; y: number } {
  return hostPointToPage({ x: Number(hostX) || 0, y: Number(hostY) || 0 }, guestOffset());
}

/** 宿主选区 → 钳制在 guest 内的页面矩形（截图选区）。 */
function pageSelection(payload: Record<string, unknown>): { x: number; y: number; w: number; h: number } {
  const offset = guestOffset();
  const bounds = guestBounds();
  const hx = Number(payload.x) || 0;
  const hy = Number(payload.y) || 0;
  const hw = Number(payload.w) || 0;
  const hh = Number(payload.h) || 0;
  const left = Math.max(Math.min(hx, hx + hw), bounds.left);
  const top = Math.max(Math.min(hy, hy + hh), bounds.top);
  const right = Math.min(Math.max(hx, hx + hw), bounds.right);
  const bottom = Math.min(Math.max(hy, hy + hh), bounds.bottom);
  return {
    x: Math.round(left - offset.left),
    y: Math.round(top - offset.top),
    w: Math.round(Math.max(0, right - left)),
    h: Math.round(Math.max(0, bottom - top)),
  };
}

/** 把宿主覆盖层输入转成页面坐标口径的 /api/overlay/notify 载荷。 */
function translateOverlayInput(payload: Record<string, unknown>): Record<string, unknown> {
  const type = typeof payload.type === "string" ? payload.type : "";
  if (type === "move" || type === "click" || type === "right" || type === "mask-click") {
    const point = pagePoint(Number(payload.x), Number(payload.y));
    return { ...payload, x: point.x, y: point.y };
  }
  if (type === "shot-select") return { ...payload, ...pageSelection(payload) };
  if (type === "shot-full") {
    const bounds = guestBounds();
    return { ...payload, w: Math.round(bounds.right - bounds.left), h: Math.round(bounds.bottom - bounds.top) };
  }
  return payload;
}

/** 处理覆盖层 notify 响应：高亮重绘 / 批注弹框 / 截图预览回写。 */
function handleOverlayResponse(payload: Record<string, unknown>, data: unknown): void {
  const type = typeof payload.type === "string" ? payload.type : "";
  const result = (data ?? {}) as {
    hit?: { rect?: unknown; selector?: unknown };
    record?: { image?: unknown; selector?: unknown; index?: unknown };
  };
  if (type === "move") {
    const rect = result.hit?.rect;
    const pageRect = Array.isArray(rect) && rect.length === 4 ? (rect.map((item) => Number(item)) as PageRect) : null;
    if (!pageRect || pageRect.some((item) => !Number.isFinite(item))) {
      lastHighlight = null;
      dispatch("overlay-redraw", { rects: [], marks: [] });
      return;
    }
    const box = pageRectToHost(pageRect, guestOffset());
    lastHighlight = box;
    dispatch("overlay-redraw", {
      rects: [{ x: box.left, y: box.top, w: box.width, h: box.height, color: 0xffc107 }],
      marks: [],
    });
    return;
  }
  if (type === "click") {
    const selector =
      typeof result.record?.selector === "string"
        ? result.record.selector
        : typeof result.hit?.selector === "string"
          ? result.hit.selector
          : "";
    if (selector) {
      dispatch("overlay-note-input", { x: Number(payload.x) || 0, y: Number(payload.y) || 0, selector });
    }
    return;
  }
  if (type === "shot-select" || type === "shot-full" || type === "shot-now") {
    const image = result.record?.image;
    if (typeof image === "string" && image.length > 0) {
      dispatch("overlay-shot-preview", { dataUrl: toDataUrl(image) });
    }
    return;
  }
  if (type === "shot-save" || type === "shot-cancel" || type === "shot-send") {
    dispatch("overlay-shot-preview-hide", null);
    return;
  }
  if (type === "right" || type === "cancel") {
    dispatch("overlay-note-pop-hide", null);
  }
}

function installOverlayAnnotate(): void {
  on("annotate-state", (event) => {
    const state = (event as { payload?: { annotate?: unknown; shot?: unknown } | null }).payload;
    annotateActive = state?.annotate === true;
    shotActive = state?.shot === true;
    const mode = annotateActive ? "annotate" : shotActive ? "shot" : "none";
    if (mode === "none") {
      lastHighlight = null;
      dispatch("overlay-redraw", { rects: [], marks: [] });
      dispatch("overlay-note-pop-hide", null);
      dispatch("overlay-shot-preview-hide", null);
    }
    // 先让覆盖层切模式，再切 active（避免等待 active 的外部逻辑抢跑到旧模式）。
    overlayMode = mode;
    dispatch("overlay-mode", mode);
    applyOverlayDom();
  });

  // 批注/截图模式下 Escape 由宿主兜底退出（覆盖层右键走 overlay-input/right）。
  window.addEventListener("keydown", (event) => {
    if ((!annotateActive && !shotActive) || event.key !== "Escape") return;
    void request("/api/overlay/mode", { mode: "none" }).catch(() => {});
  });
}

contextBridge.exposeInMainWorld("btHost", {
  overlay,
  selfTest,
  lastHighlight: () => lastHighlight,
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

/** 启动宿主就绪等待：与旧版不同，宿主 DOM 由 React 异步挂载，#guest 出现才算就绪。 */
function startHostLifecycle(): void {
  if (hostContainer()) {
    markHostReady();
    return;
  }
  observeHostDom();
  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        tryMarkHostReady();
        observeHostDom();
      },
      { once: true },
    );
  }
  // 兜底：即使 MutationObserver 漏事件，也再检查一次(仍缺 #guest 则等后续 whenHostReady 触发)。
  hostReadyTimer = setTimeout(() => tryMarkHostReady(), 1000);
}
startHostLifecycle();
