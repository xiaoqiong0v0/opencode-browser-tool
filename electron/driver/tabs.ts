import {
  session,
  webContents,
  type BrowserWindow,
  type WebContents,
} from "electron";
import type {
  DownloadDriver,
  Driver,
  DriverEvent,
  DriverEventSource,
  HistoryDriver,
  LoggerLike,
  TabDriver,
  TabInfo,
  TabResult,
  TargetDriver,
} from "../shared/types.js";
import { PAGE_PARTITION } from "../shared/types.js";
import { themeBackground, type ResolvedTheme, type ThemeSource } from "../shared/theme.js";
import { TAB_HOST_CHANNELS, type TabHostCreateRequest } from "../shared/ipc.js";
import { CommandBus } from "./cdp.js";
import { createElectronDownloads } from "./downloads.js";
import { ElectronEventSource } from "./events.js";
import { PageLoadHook } from "./page-load.js";
import { ElectronMedia } from "./media.js";
import { ElectronTarget } from "./target.js";
import { ElectronWindow } from "./window.js";

/** 宿主页就绪与单个标签挂载的有界等待。 */
const HOST_READY_TIMEOUT_MS = 15_000;
const TAB_ATTACH_TIMEOUT_MS = 15_000;
const GUEST_RESOLVE_TIMEOUT_MS = 5_000;
const GUEST_LOAD_TIMEOUT_MS = 15_000;

/** 未注入主题源时的回退：保持浅色背景（与旧行为一致）。 */
const LIGHT_THEME_SOURCE: ThemeSource = {
  current: () => "light",
  subscribe: () => () => {},
};

/** 仅空白文档按主题注入底色：不干扰真实页面自身背景。 */
function isBlankDocument(url: string): boolean {
  return (
    url === "" ||
    url === "about:blank" ||
    url.startsWith("about:blank#") ||
    url.startsWith("about:blank?")
  );
}

function blankBackgroundCss(color: string): string {
  return `html, body { background-color: ${color} !important; }`;
}

interface TabEntry {
  id: number;
  contents: WebContents;
  bus: CommandBus;
  events: ElectronEventSource;
  target: ElectronTarget;
  /** 事件桥订阅取消；null 表示当前未订阅（恢复路径据此保持幂等）。 */
  unsubscribe: (() => void) | null;
  /** 崩溃/销毁后置 false；`pruneGone` 据此移除条目，避免下标错位。 */
  alive: boolean;
}

/** 汇总各 tab 的事件源；DriverEvent 自带稳定 tab id。 */
class CompositeEventSource implements DriverEventSource {
  private readonly handlers = new Set<(event: DriverEvent) => void>();

  subscribe(handler: (event: DriverEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  emit(event: DriverEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch {
        // 订阅者异常不得中断事件转发。
      }
    }
  }
}

interface AttachWaiter {
  tabId: number;
  resolve: (guestId: number) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** 一次 create 请求的配对令牌；超时后保留墓碑，让迟到的 guest 被正确消费。 */
interface PendingCreate {
  seq: number;
  tabId: number;
  abandoned: boolean;
}

/**
 * 宿主页标签桥：主进程只发指令，宿主页负责 `<webview>` 的 DOM 生命周期。
 *
 * guest 由主进程 `did-attach-webview` 事件拿到，按 create 的**序号令牌**与
 * 请求配对（而不是按 tabId 摘除）：create 超时后仍保留墓碑，迟到的 guest 会
 * 消费自己的墓碑并被关闭，不会错配给下一个 create。`onAttach` 在拿到 guest 时
 * 立即执行（用于第一时间安装 `setWindowOpenHandler`，不等页面加载完成）。
 */
class TabHostBridge {
  private readonly waiters = new Map<number, AttachWaiter>();
  /** 尚未拿到 guest 的 create，按发起顺序排列（含超时墓碑）。 */
  private readonly pending: PendingCreate[] = [];
  private nextSeq = 0;
  private readonly onGuestAttached = (_event: unknown, guest: WebContents): void => {
    if (guest.hostWebContents !== this.owner) return;
    const ticket = this.pending.shift();
    if (!ticket) {
      this.closeGuest(guest);
      return;
    }
    const waiter = this.waiters.get(ticket.seq);
    if (ticket.abandoned || !waiter) {
      this.closeGuest(guest);
      return;
    }
    this.waiters.delete(ticket.seq);
    clearTimeout(waiter.timer);
    try {
      this.onAttach?.(guest, ticket.tabId);
    } catch {
      // 安装窗口打开策略失败不影响标签可用性。
    }
    if (guest.isDestroyed()) {
      waiter.reject(new Error(`tab ${ticket.tabId} guest is already destroyed`));
      return;
    }
    waiter.resolve(guest.id);
  };

  constructor(
    private readonly owner: WebContents,
    private readonly timeoutMs: number,
    private readonly onAttach?: (guest: WebContents, tabId: number) => void,
  ) {
    owner.on("did-attach-webview", this.onGuestAttached);
  }

  async create(tabId: number, url: string): Promise<number> {
    if (this.owner.isDestroyed()) throw new Error("host window is destroyed");
    const request: TabHostCreateRequest = { tabId, url };
    const seq = this.nextSeq++;
    const ticket: PendingCreate = { seq, tabId, abandoned: false };
    this.pending.push(ticket);
    const attached = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 不摘除墓碑：若宿主已创建 webview，迟到的 guest 仍需被消费并关闭。
        ticket.abandoned = true;
        this.waiters.delete(seq);
        reject(new Error(`timed out creating tab ${tabId}`));
      }, this.timeoutMs);
      this.waiters.set(seq, { tabId, resolve, reject, timer });
    });
    try {
      this.send(TAB_HOST_CHANNELS.create, request);
    } catch (error) {
      ticket.abandoned = true;
      const waiter = this.waiters.get(seq);
      if (waiter) {
        this.waiters.delete(seq);
        clearTimeout(waiter.timer);
      }
      // 发送失败时宿主不会创建 webview，墓碑必须移除，避免吞掉下一个 guest。
      const index = this.pending.indexOf(ticket);
      if (index >= 0) this.pending.splice(index, 1);
      throw error;
    }
    return attached;
  }

  activate(tabId: number): void {
    this.send(TAB_HOST_CHANNELS.activate, { tabId });
  }

  close(tabId: number): void {
    this.send(TAB_HOST_CHANNELS.close, { tabId });
  }

  dispose(): void {
    this.owner.removeListener("did-attach-webview", this.onGuestAttached);
    for (const [seq, waiter] of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`tab host disposed before tab ${waiter.tabId} attached (seq ${seq})`));
    }
    this.waiters.clear();
    this.pending.length = 0;
  }

  /** 丢弃没有对应 create 的 guest。 */
  private closeGuest(guest: WebContents): void {
    try {
      guest.close();
    } catch {
      // 已销毁时忽略。
    }
  }

  private send(channel: string, payload: unknown): void {
    if (this.owner.isDestroyed()) throw new Error("host window is destroyed");
    this.owner.send(channel, payload);
  }
}

interface TabbedDriverOptions {
  /** 默认下载目录（<sessionDataDir>/downloads）。 */
  defaultDirectory: string;
  initialUrl?: string;
  /** 主题源：新 guest attach 与主题切换时据此同步 guest 背景色。 */
  theme?: ThemeSource;
}

/** 等待宿主页首次加载完成，确保 preload 已装好 IPC 监听。 */
function waitForHostLoad(win: BrowserWindow, timeoutMs: number): Promise<void> {
  const contents = win.webContents;
  const loaded = (): boolean => !contents.isDestroyed() && !contents.isLoading() && contents.getURL().length > 0;
  if (loaded()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      contents.removeListener("did-finish-load", onLoad);
      contents.removeListener("destroyed", onDestroyed);
    };
    const finish = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onLoad = (): void => finish();
    const onDestroyed = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("host window was destroyed before it finished loading"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("host page did not finish loading"));
    }, timeoutMs);
    contents.once("did-finish-load", onLoad);
    contents.once("destroyed", onDestroyed);
    if (loaded()) finish();
  });
}

/** 宿主页回传 guest id 后，主进程可能晚一拍才能在 `webContents.fromId` 找到。 */
async function resolveGuest(guestId: number, timeoutMs: number): Promise<WebContents> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = webContents.fromId(guestId);
    if (found) return found;
    if (Date.now() >= deadline) throw new Error(`guest webContents ${guestId} is unavailable`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * 等待 guest 首次加载完成（有界）；超时只告警，不把尚未完成的导航当成成功。
 * 返回时保证至少已过一次主 frame 文档生命周期，CDP 命令可稳定响应。
 */
async function waitForGuestLoad(contents: WebContents, timeoutMs: number, logger: LoggerLike): Promise<void> {
  if (contents.isDestroyed()) return;
  if (!contents.isLoading() && contents.getURL().length > 0) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      contents.removeListener("did-finish-load", finish);
      contents.removeListener("did-fail-load", finish);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      contents.removeListener("did-finish-load", finish);
      contents.removeListener("did-fail-load", finish);
      logger.warn(`guest load timed out after ${timeoutMs}ms`);
      resolve();
    }, timeoutMs);
    contents.once("did-finish-load", finish);
    contents.once("did-fail-load", finish);
    if (!contents.isDestroyed() && !contents.isLoading() && contents.getURL().length > 0) finish();
  });
}

/**
 * 多标签 Driver：标签页面由宿主页 `<webview>` 承载，主进程经 `webContents.fromId`
 * 拿到 guest 做 CDP attach 与原生输入。
 *
 * 宿主 DOM 里的浮层与侧栏因此始终位于页面之上；隐藏标签只切 `display`，
 * webContents 保留，切换不重载。
 */
class TabbedDriver implements Driver, TabDriver {
  readonly events = new CompositeEventSource();
  readonly tabs: TabDriver = this;
  readonly downloads: DownloadDriver & { dispose(): void };
  readonly window: ElectronWindow;
  readonly media: ElectronMedia;
  readonly pages: PageLoadHook;
  private readonly entries: TabEntry[] = [];
  private readonly closeHandlers = new Set<(tabId: number) => void>();
  /** 首个 `did-finish-load` 可能早于条目入表；先缓存 URL，入表后补发。 */
  private readonly pendingLoads = new Map<number, string>();
  private readonly host: TabHostBridge;
  private readonly theme: ThemeSource;
  private readonly unsubscribeTheme: () => void;
  private readonly blankCssSeq = new WeakMap<WebContents, number>();
  private readonly blankCssKeys = new WeakMap<WebContents, string>();
  private active = -1;
  private nextId = 0;
  private closed = false;

  constructor(
    private readonly win: BrowserWindow,
    private readonly logger: LoggerLike,
    options: TabbedDriverOptions,
  ) {
    this.theme = options.theme ?? LIGHT_THEME_SOURCE;
    this.host = new TabHostBridge(win.webContents, TAB_ATTACH_TIMEOUT_MS, (guest, tabId) => {
      // guest 刚 attach 就按当前主题设置底色，避免 about:blank / 首帧空白露白。
      this.bindGuestTheme(guest);
      this.applyGuestBackground(guest, this.theme.current());
      // 必须在 did-attach-webview 时立即挂监听：新建标签的首个 did-finish-load
      // 往往早于 waitForGuestLoad 返回，晚挂会丢掉首次注入触发。
      this.bindWindowOpen(guest);
      this.bindPageLoad(tabId, guest);
    });
    this.unsubscribeTheme = this.theme.subscribe((theme) => this.applyThemeToAll(theme));
    this.downloads = createElectronDownloads(session.fromPartition(PAGE_PARTITION), options.defaultDirectory, logger);
    this.window = new ElectronWindow({
      win,
      activeContents: () => this.activeEntry()?.contents ?? null,
      resumeCdp: () => this.resumeActiveCdp(),
    });
    this.media = new ElectronMedia({
      bus: () => {
        const entry = this.activeEntry();
        if (!entry) throw new Error("no active tab");
        return entry.bus;
      },
      resize: (width, height) => this.window.resize(width, height),
    });
    this.pages = new PageLoadHook((tabId) => this.entries.find((entry) => entry.id === tabId)?.bus);
  }

  async initialize(url = "about:blank"): Promise<void> {
    await this.create(url);
  }

  target(): TargetDriver {
    const active = this.activeEntry();
    if (!active) throw new Error("no active tab");
    return active.target;
  }

  get history(): HistoryDriver {
    return this.target().history;
  }

  isReady(): boolean {
    const active = this.activeEntry();
    return !this.closed && !!active && active.bus.isReady() && !active.contents.isDestroyed();
  }

  /** 先剔除已崩溃/销毁的条目，再按数组顺序映射，保证下标与 active/switchTo 一致。 */
  list(): TabInfo[] {
    this.pruneGone();
    return this.entries.map((entry, index) => ({
      id: entry.id,
      url: entry.contents.getURL() || "about:blank",
      title: entry.contents.getTitle() || "",
      loading: !entry.contents.isDestroyed() && entry.contents.isLoading(),
      active: index === this.active,
    }));
  }

  activeIndex(): number {
    this.pruneGone();
    return this.active;
  }

  onClosed(handler: (tabId: number) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  async create(url: string): Promise<TabResult> {
    const entry = await this.addEntry(url);
    const index = this.entries.indexOf(entry);
    this.show(index);
    return { index, url: entry.contents.getURL() || url };
  }

  async switchTo(index: number): Promise<TabResult> {
    this.pruneGone();
    this.assertIndex(index);
    this.show(index);
    const entry = this.entries[index];
    return { index, url: entry.contents.getURL() || "about:blank" };
  }

  async closeTab(index?: number): Promise<{ closed: number; active: number; count: number }> {
    this.pruneGone();
    const target = index === undefined || index < 0 ? this.active : index;
    this.assertIndex(target);
    const wasActive = target === this.active;
    this.detachEntry(target);
    if (this.entries.length === 0) {
      await this.addEntry("about:blank");
      this.active = -1;
      this.show(0);
    } else if (wasActive) {
      this.active = Math.min(target, this.entries.length - 1);
      this.show(this.active);
    }
    return { closed: target, active: this.active, count: this.entries.length };
  }

  async waitForNewTab(previousCount: number, timeoutMs: number, signal?: AbortSignal): Promise<TabResult> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error("wait for new tab canceled");
      this.pruneGone();
      if (this.entries.length > previousCount) {
        const index = this.entries.length - 1;
        const entry = this.entries[index];
        return { index, url: entry.contents.getURL() || "about:blank" };
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("no new tab opened within timeout");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.downloads.dispose();
    for (const [index, entry] of [...this.entries.entries()].reverse()) {
      this.detachEntry(index);
    }
    this.entries.length = 0;
    this.active = -1;
    this.closeHandlers.clear();
    this.pendingLoads.clear();
    this.pages.dispose();
    this.unsubscribeTheme();
    this.host.dispose();
  }

  /** 关闭 DevTools 后确保 CDP 仍可用；重复调用不得重复订阅事件。 */
  private async resumeActiveCdp(): Promise<void> {
    const entry = this.activeEntry();
    if (!entry || entry.contents.isDestroyed()) return;
    entry.bus.attach();
    await entry.events.enable();
    if (!entry.unsubscribe) {
      entry.unsubscribe = entry.events.subscribe((event) => this.events.emit(event));
    }
  }

  /** target=_blank/window.open 走这里，不弹新窗口（在 did-attach 时立即安装）。 */
  private async addEntry(url: string): Promise<TabEntry> {
    if (this.closed) throw new Error("driver is closed");
    const tabId = this.nextId++;
    let contents: WebContents | null = null;
    try {
      const guestId = await this.host.create(tabId, url || "about:blank");
      contents = await resolveGuest(guestId, GUEST_RESOLVE_TIMEOUT_MS);
      const bus = new CommandBus(contents.debugger);
      let events: ElectronEventSource;
      try {
        bus.attach();
        events = new ElectronEventSource(bus, tabId);
        await events.enable();
      } catch (error) {
        bus.detach();
        throw error;
      }
      await waitForGuestLoad(contents, GUEST_LOAD_TIMEOUT_MS, this.logger);
      const target = new ElectronTarget(bus, contents);
      const entry: TabEntry = {
        id: tabId,
        contents,
        bus,
        events,
        target,
        unsubscribe: null,
        alive: true,
      };
      entry.unsubscribe = events.subscribe((event) => this.events.emit(event));
      this.entries.push(entry);
      // attach 到入表之间可能发生主题切换：入表后再按当前主题同步一次。
      this.applyGuestBackground(entry.contents, this.theme.current());
      // did-attach 时已挂监听；若首个加载事件早于入表，这里补发一次。
      const pending = this.pendingLoads.get(tabId);
      if (pending) {
        this.pendingLoads.delete(tabId);
        this.pages.notifyLoad(tabId, pending);
      }
      const guest = contents;
      guest.once("destroyed", () => this.onEntryGone(entry, "destroyed"));
      guest.on("render-process-gone", () => this.onEntryGone(entry, "render-process-gone"));
      return entry;
    } catch (error) {
      this.pendingLoads.delete(tabId);
      try {
        this.host.close(tabId);
      } catch {
        // 宿主页已销毁时忽略。
      }
      if (contents && !contents.isDestroyed()) {
        try {
          contents.close();
        } catch {
          // 已销毁时忽略。
        }
      }
      throw error;
    }
  }

  private show(index: number): void {
    const next = this.entries[index];
    if (!next) return;
    this.active = index;
    try {
      this.host.activate(next.id);
    } catch (error) {
      this.logger.warn("activate tab failed", error);
    }
    try {
      next.contents.focus();
    } catch {
      // 窗口尚未就绪时忽略。
    }
  }

  /**
   * 按主题设置单个 guest 的页面底色。
   *
   * Electron 45 的 WebContents 没有 setBackgroundColor（只有 View/BrowserWindow 有）：
   * 若运行时提供则直接调用；当前兜底为「guest 保持透明 + 宿主 #guest CSS 主题变量」
   * 覆盖加载前空白，并仅对 about:blank 文档插入/替换底色样式（不干扰真实页面）。
   */
  private applyGuestBackground(contents: WebContents, theme: ResolvedTheme): void {
    if (contents.isDestroyed()) return;
    const color = themeBackground(theme);
    const legacy = contents as unknown as { setBackgroundColor?: (value: string) => void };
    if (typeof legacy.setBackgroundColor === "function") {
      try {
        legacy.setBackgroundColor(color);
      } catch (error) {
        this.logger.warn("set guest background color failed", error);
      }
    }
    void this.syncBlankBackground(contents, color);
  }

  /** 只对 about:blank 文档同步底色样式；主题快速切换时用序号丢弃过期结果。 */
  private async syncBlankBackground(contents: WebContents, color: string): Promise<void> {
    const seq = (this.blankCssSeq.get(contents) ?? 0) + 1;
    this.blankCssSeq.set(contents, seq);
    const previous = this.blankCssKeys.get(contents);
    if (previous) {
      this.blankCssKeys.delete(contents);
      try {
        await contents.removeInsertedCSS(previous);
      } catch {
        // 旧文档已卸载时移除失败可忽略。
      }
    }
    if (contents.isDestroyed() || this.blankCssSeq.get(contents) !== seq) return;
    if (!isBlankDocument(contents.getURL())) return;
    try {
      const key = await contents.insertCSS(blankBackgroundCss(color));
      if (contents.isDestroyed() || this.blankCssSeq.get(contents) !== seq) {
        try {
          await contents.removeInsertedCSS(key);
        } catch {
          // 已销毁时忽略。
        }
        return;
      }
      this.blankCssKeys.set(contents, key);
    } catch (error) {
      this.logger.warn("set blank guest background failed", error);
    }
  }

  /** 宿主页在 guest 文档就绪时按当前主题重新同步（导航到 about:blank 也生效）。 */
  private bindGuestTheme(guest: WebContents): void {
    guest.on("dom-ready", () => {
      this.applyGuestBackground(guest, this.theme.current());
    });
  }

  /** 主题切换时同步全部存量标签。 */
  private applyThemeToAll(theme: ResolvedTheme): void {
    for (const entry of this.entries) {
      this.applyGuestBackground(entry.contents, theme);
    }
  }

  /** guest 刚 attach 时立即订阅加载完成；条目未入表则缓存 URL，入表后补发。 */
  private bindPageLoad(tabId: number, guest: WebContents): void {
    guest.on("did-finish-load", () => {
      if (guest.isDestroyed()) return;
      const loadedUrl = guest.getURL();
      if (!loadedUrl) return;
      const entry = this.entries.find((item) => item.id === tabId);
      if (!entry) {
        this.pendingLoads.set(tabId, loadedUrl);
        return;
      }
      this.pages.notifyLoad(tabId, loadedUrl);
    });
  }

  /** 安装窗口打开策略：在 guest 刚 attach 时立即设置，避免页面在加载期自行开窗。 */
  private bindWindowOpen(guest: WebContents): void {
    try {
      guest.setWindowOpenHandler(({ url }) => {
        if (url && url !== "about:blank") {
          void this.create(url).catch((error) => this.logger.warn("open new tab failed", error));
        }
        return { action: "deny" };
      });
    } catch (error) {
      this.logger.warn("set window open handler failed", error);
    }
  }

  /** 移除指定下标的标签：解绑事件、断开 CDP、删 DOM，并修正 active 下标。 */
  private detachEntry(index: number): void {
    const entry = this.entries[index];
    if (!entry) return;
    entry.alive = false;
    entry.unsubscribe?.();
    entry.unsubscribe = null;
    entry.events.dispose();
    this.pendingLoads.delete(entry.id);
    try {
      entry.bus.detach();
    } catch (error) {
      this.logger.warn(`detach tab ${entry.id} failed`, error);
    }
    try {
      this.host.close(entry.id);
    } catch (error) {
      this.logger.warn("close tab failed", error);
    }
    this.entries.splice(index, 1);
    if (this.active === index) this.active = -1;
    else if (this.active > index) this.active -= 1;
    for (const handler of this.closeHandlers) handler(entry.id);
  }

  /** 标签销毁 / 渲染进程崩溃：立即移除，active 归空后 `isReady` 如实为 false。 */
  private onEntryGone(entry: TabEntry, reason: string): void {
    const index = this.entries.indexOf(entry);
    if (index < 0) return;
    this.logger.warn(`tab ${entry.id} ${reason}; dropping it`);
    this.detachEntry(index);
  }

  /** 同步剔除已销毁/崩溃的条目，保证列表下标与 entries 一致。 */
  private pruneGone(): void {
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry.alive && !entry.contents.isDestroyed()) continue;
      this.detachEntry(index);
    }
  }

  private activeEntry(): TabEntry | undefined {
    this.pruneGone();
    return this.entries[this.active];
  }

  private assertIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.entries.length) {
      throw new Error(`tab index out of range: ${index} (0-based; ${this.entries.length} tabs open)`);
    }
  }
}

/**
 * 创建多标签 Driver：宿主页先加载完成，再建初始标签 about:blank。
 * 下载采集绑定同一 persist:bt-page session。
 */
export async function createElectronDriver(
  win: BrowserWindow,
  logger: LoggerLike,
  options: TabbedDriverOptions,
): Promise<Driver> {
  await waitForHostLoad(win, HOST_READY_TIMEOUT_MS);
  const driver = new TabbedDriver(win, logger, options);
  await driver.initialize(options.initialUrl);

  logger.info("driver attached to tab 0");
  return driver;
}
