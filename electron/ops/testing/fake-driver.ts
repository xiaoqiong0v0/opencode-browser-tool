import { basename, join } from "node:path";
import type {
  AxNode,
  AxOptions,
  ConsoleEvent,
  DeviceApplyResult,
  DevicePreset,
  DevtoolsResult,
  DragDriver,
  DragOptions,
  DownloadDriver,
  DownloadEvent,
  DownloadState,
  Driver,
  DriverEvent,
  DriverEventSource,
  EvalOptions,
  FileInputOptions,
  FrameInfo,
  FrameOrigin,
  HistoryDriver,
  InputDriver,
  Json,
  MediaDriver,
  NetworkEventData,
  MouseEventInput,
  NavigateResult,
  PageLoadEvent,
  PendingDownload,
  Point,
  ResizeResult,
  ScreenshotOptions,
  TabDriver,
  TabInfo,
  TabResult,
  TargetDriver,
  TouchDriver,
  TouchEventType,
  TouchPointInput,
  ViewportDriver,
  ViewportInfo,
  WheelEventInput,
  WindowDriver,
} from "../../shared/types.js";
import { keyDefinition, keyStrokes, modifierBit } from "../../driver/keys.js";

export interface DriverCall {
  method: string;
  args: unknown;
}

export interface FakeDriverOptions {
  evaluate?: (script: string, opts?: EvalOptions) => Json | Promise<Json>;
  screenshot?: (opts?: ScreenshotOptions) => Uint8Array | Promise<Uint8Array>;
  viewport?: ViewportInfo;
  navigate?: (url: string) => NavigateResult | Promise<NavigateResult>;
  accessibility?: (opts?: AxOptions) => AxNode | Promise<AxNode>;
  frames?: (script: string, frameId: string) => Json | Promise<Json>;
  history?: { canBack?: boolean; canForward?: boolean; url?: string };
  downloadDirectory?: string;
  downloadCount?: number;
  resize?: (width: number, height: number) => ResizeResult | Promise<ResizeResult>;
  devtools?: (action: "open" | "close" | "toggle") => DevtoolsResult | Promise<DevtoolsResult>;
  devices?: DevicePreset[];
  applyDevice?: (name: string) => DeviceApplyResult | Promise<DeviceApplyResult>;
  injectEvaluate?: (tabId: number, script: string, opts?: EvalOptions) => Json | Promise<Json>;
}

interface FakeTab {
  id: number;
  url: string;
  title: string;
}

/** 可编排的假 Driver：记录调用，覆盖 Driver 接口全部方法。 */
export class FakeDriver implements Driver {
  readonly calls: DriverCall[] = [];
  readonly events: FakeEventSource = new FakeEventSource();
  readonly tabs: FakeTabs;
  readonly downloads: FakeDownloads;
  readonly history: FakeHistory;
  readonly window: FakeWindow;
  readonly media: FakeMedia;
  readonly pages: FakeInject;
  readonly drag: FakeDrag;
  readonly touch: FakeTouch;
  private readonly targetDriver: TargetDriver;
  private closed = false;
  private evaluateImpl: (script: string, opts?: EvalOptions) => Json | Promise<Json>;
  private screenshotImpl: (opts?: ScreenshotOptions) => Uint8Array | Promise<Uint8Array>;
  private viewportValue: ViewportInfo;
  private navigateImpl: (url: string) => NavigateResult | Promise<NavigateResult>;
  private accessibilityImpl: (opts?: AxOptions) => AxNode | Promise<AxNode>;
  private framesImpl: (script: string, frameId: string) => Json | Promise<Json>;
  private frameOrigin: Point = { x: 0, y: 0 };
  private frameId = "frame-child";

  constructor(options: FakeDriverOptions = {}) {
    this.evaluateImpl = options.evaluate ?? (() => null);
    this.screenshotImpl = options.screenshot ?? (() => new Uint8Array([137, 80, 78, 71]));
    this.viewportValue = options.viewport ?? { width: 800, height: 600, scrollX: 0, scrollY: 0 };
    this.navigateImpl = options.navigate ?? (() => ({ frameId: "frame", loaderId: "loader" }));
    this.accessibilityImpl = options.accessibility ?? (() => ({ role: "generic" }));
    this.framesImpl = options.frames ?? (() => null);
    const record = (method: string, args: unknown): void => this.record(method, args);
    this.tabs = new FakeTabs(record, options);
    this.downloads = new FakeDownloads(record, options);
    this.history = new FakeHistory(record, options);
    this.window = new FakeWindow(record, options);
    this.media = new FakeMedia(record, options);
    this.pages = new FakeInject(record, options);
    this.drag = new FakeDrag(record);
    this.touch = new FakeTouch(record);
    const input: InputDriver = {
      mouse: async (event: MouseEventInput) => {
        this.record("input.mouse", event);
      },
      wheel: async (event: WheelEventInput) => {
        this.record("input.wheel", event);
      },
      insertText: async (text: string) => {
        this.record("input.insertText", text);
      },
      pressKey: async (name: string, modifiers = 0) => {
        const definition = keyDefinition(name);
        if (!definition) throw new Error(`unsupported key: ${name}`);
        this.record("input.pressKey", { name, modifiers: modifiers || modifierBit(name) });
        for (const stroke of keyStrokes(definition, modifiers)) this.record("input.key", stroke);
      },
    };
    const viewport: ViewportDriver = {
      info: async () => {
        this.record("viewport.info", undefined);
        return this.viewportValue;
      },
    };
    const frames = {
      list: async (): Promise<FrameInfo[]> => {
        this.record("frames.list", undefined);
        return [{ frameId: "frame-main", url: "about:blank" }, { frameId: this.frameId, url: "about:blank" }];
      },
      resolve: async (selector: string): Promise<FrameOrigin> => {
        this.record("frames.resolve", selector);
        return { frameId: this.frameId, originX: this.frameOrigin.x, originY: this.frameOrigin.y };
      },
      evaluate: async (frameId: string, script: string, opts?: EvalOptions): Promise<Json> => {
        this.record("frames.evaluate", { frameId, script, opts });
        return this.framesImpl(script, frameId);
      },
    };
    const files = {
      setInputFiles: async (opts: FileInputOptions): Promise<void> => {
        this.record("files.setInputFiles", opts);
      },
    };
    this.targetDriver = {
      input,
      viewport,
      frames,
      files,
      drag: this.drag,
      touch: this.touch,
      evaluate: async (script: string, opts?: EvalOptions): Promise<Json> => {
        this.record("evaluate", { script, opts });
        return this.evaluateImpl(script, opts);
      },
      screenshot: async (opts?: ScreenshotOptions): Promise<Uint8Array> => {
        this.record("screenshot", opts);
        return this.screenshotImpl(opts);
      },
      navigate: async (url: string): Promise<NavigateResult> => {
        this.record("navigate", url);
        return this.navigateImpl(url);
      },
      accessibility: async (opts?: AxOptions): Promise<AxNode> => {
        this.record("accessibility", opts);
        return this.accessibilityImpl(opts);
      },
      history: this.history,
    };
  }

  setEvaluate(handler: (script: string, opts?: EvalOptions) => Json | Promise<Json>): void {
    this.evaluateImpl = handler;
  }

  setScreenshot(handler: (opts?: ScreenshotOptions) => Uint8Array | Promise<Uint8Array>): void {
    this.screenshotImpl = handler;
  }

  setViewport(value: ViewportInfo): void {
    this.viewportValue = value;
  }

  /** 设置 iframe 内容盒原点（iframe_click 换算坐标用）。 */
  setFrameOrigin(point: Point): void {
    this.frameOrigin = point;
  }

  target(): TargetDriver {
    return this.targetDriver;
  }

  isReady(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.record("close", undefined);
  }

  emit(event: DriverEvent): void {
    this.events.emit(event);
  }

  emitConsole(event: Omit<ConsoleEvent, "type"> & { type?: "console" | "exception" }): void {
    this.events.emit({ ...event, type: event.type ?? "console", tab: event.tab ?? 0 });
  }

  emitNetwork(event: Omit<NetworkEventData, "type">): void {
    this.events.emit({ ...event, type: "network", tab: event.tab ?? 0 });
  }

  emitNavigation(url: string, tab = 0): void {
    this.events.emit({ type: "navigation", url, timestamp: Date.now(), tab });
  }

  emitLoad(tab = 0): void {
    this.events.emit({ type: "load", timestamp: Date.now(), tab });
  }

  callsOf(method: string): DriverCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  private record(method: string, args: unknown): void {
    this.calls.push({ method, args });
  }
}

class FakeEventSource implements DriverEventSource {
  private readonly handlers = new Set<(event: DriverEvent) => void>();

  subscribe(handler: (event: DriverEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  emit(event: DriverEvent): void {
    for (const handler of this.handlers) handler(event);
  }
}

/** 假拖拽原语：可编排拦截数据与等待失败。 */
export class FakeDrag implements DragDriver {
  /** `waitForIntercepted` 返回的 dragData；null 表示未收到拦截事件。 */
  data: Json | null = { items: [] };
  /** 为 true 时 `waitForIntercepted` 抛「未开始拖拽」。 */
  failWait = false;
  /** 当前拦截开关状态（测试断言用）。 */
  interceptEnabled = false;

  constructor(private readonly record: (method: string, args: unknown) => void) {}

  async setIntercept(enabled: boolean, opts?: DragOptions): Promise<void> {
    this.interceptEnabled = enabled;
    this.record("drag.setIntercept", { enabled, opts });
  }

  async waitForIntercepted(timeoutMs: number, signal?: AbortSignal): Promise<Json> {
    this.record("drag.waitForIntercepted", { timeoutMs, aborted: signal?.aborted ?? false });
    if (this.failWait) throw new Error("drag: not started (no dragIntercepted event)");
    if (this.data === null) throw new Error("drag: not started (dragIntercepted missing data)");
    return this.data;
  }

  async dispatch(
    type: "dragEnter" | "dragOver" | "drop",
    x: number,
    y: number,
    data: Json,
    opts?: DragOptions,
  ): Promise<void> {
    this.record("drag.dispatch", { type, x, y, data, opts });
  }
}

/** 假触摸原语：记录派发的点集，可指定某类事件失败。 */
export class FakeTouch implements TouchDriver {
  /** 指定类型的事件抛错（模拟 CDP 失败）。 */
  failType: TouchEventType | null = null;
  /** 是否被要求失效（导航/关页）。 */
  invalidated = false;

  constructor(private readonly record: (method: string, args: unknown) => void) {}

  async dispatch(
    type: TouchEventType,
    points: TouchPointInput[],
    opts?: DragOptions,
  ): Promise<void> {
    this.record("touch.dispatch", { type, points, opts });
    if (this.failType === type) throw new Error(`synthetic ${type} failure`);
  }

  invalidate(): void {
    this.invalidated = true;
    this.record("touch.invalidate", undefined);
  }
}

class FakeTabs implements TabDriver {
  private readonly tabs: FakeTab[] = [{ id: 0, url: "about:blank", title: "" }];
  private active = 0;
  private nextId = 1;
  private readonly closeHandlers = new Set<(tabId: number) => void>();

  constructor(
    private readonly record: (method: string, args: unknown) => void,
    private readonly options: FakeDriverOptions,
  ) {}

  list(): TabInfo[] {
    return this.tabs.map((tab, index) => ({
      id: tab.id,
      url: tab.url,
      title: tab.title,
      active: index === this.active,
    }));
  }

  activeIndex(): number {
    return this.active;
  }

  async create(url: string): Promise<TabResult> {
    this.record("tabs.create", url);
    const tab = { id: this.nextId++, url, title: "" };
    this.tabs.push(tab);
    this.active = this.tabs.length - 1;
    return { index: this.active, url };
  }

  async switchTo(index: number): Promise<TabResult> {
    this.record("tabs.switchTo", index);
    if (!Number.isInteger(index) || index < 0 || index >= this.tabs.length) {
      throw new Error(`tab index out of range: ${index} (0-based; ${this.tabs.length} tabs open)`);
    }
    this.active = index;
    return { index, url: this.tabs[index].url };
  }

  async closeTab(index?: number): Promise<{ closed: number; active: number; count: number }> {
    const target = index === undefined || index < 0 ? this.active : index;
    this.record("tabs.close", target);
    if (!Number.isInteger(target) || target < 0 || target >= this.tabs.length) {
      throw new Error(`tab index out of range: ${target} (0-based; ${this.tabs.length} tabs open)`);
    }
    const [removed] = this.tabs.splice(target, 1);
    for (const handler of this.closeHandlers) handler(removed.id);
    if (this.tabs.length === 0) {
      this.tabs.push({ id: this.nextId++, url: "about:blank", title: "" });
      this.active = 0;
    } else if (target === this.active) {
      this.active = Math.min(target, this.tabs.length - 1);
    } else if (target < this.active) {
      this.active -= 1;
    }
    return { closed: target, active: this.active, count: this.tabs.length };
  }

  async waitForNewTab(previousCount: number, timeoutMs: number): Promise<TabResult> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.tabs.length > previousCount) {
        const index = this.tabs.length - 1;
        return { index, url: this.tabs[index].url };
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("no new tab opened within timeout");
  }

  onClosed(handler: (tabId: number) => void): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  /** 测试辅助：不经命令直接加一个标签。 */
  push(url: string): number {
    const index = this.tabs.length;
    this.tabs.push({ id: this.nextId++, url, title: "" });
    return index;
  }
}

class FakeHistory implements HistoryDriver {
  canBack: boolean;
  canForward: boolean;
  url: string;

  constructor(
    private readonly record: (method: string, args: unknown) => void,
    options: FakeDriverOptions,
  ) {
    this.canBack = options.history?.canBack ?? false;
    this.canForward = options.history?.canForward ?? false;
    this.url = options.history?.url ?? "about:blank";
  }

  async back(): Promise<{ url?: string }> {
    this.record("history.back", undefined);
    if (!this.canBack) throw new Error("no previous history entry");
    this.canForward = true;
    return { url: this.url };
  }

  async forward(): Promise<{ url?: string }> {
    this.record("history.forward", undefined);
    if (!this.canForward) throw new Error("no next history entry");
    this.canBack = true;
    return { url: this.url };
  }

  async reload(): Promise<{ url?: string }> {
    this.record("history.reload", undefined);
    return { url: this.url };
  }

  async stop(): Promise<void> {
    this.record("history.stop", undefined);
  }
}

class FakeDownloads implements DownloadDriver {
  private dir: string;
  private readonly defaultDirValue: string;
  private nextId = 0;
  private readonly handlers = new Set<(event: DownloadEvent) => void>();
  private readonly willHandlers = new Set<(pending: PendingDownload) => void>();
  private readonly paths = new Map<string, string>();
  private readonly states = new Map<string, DownloadState>();

  constructor(
    private readonly record: (method: string, args: unknown) => void,
    options: FakeDriverOptions,
  ) {
    this.dir = options.downloadDirectory ?? join("/tmp", "bt-fake-downloads");
    this.defaultDirValue = this.dir;
  }

  directory(): string {
    return this.dir;
  }

  defaultDirectory(): string {
    return this.defaultDirValue;
  }

  setDirectory(dir: string): void {
    this.dir = dir;
  }

  subscribe(handler: (event: DownloadEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onWillDownload(handler: (pending: PendingDownload) => void): () => void {
    this.willHandlers.add(handler);
    return () => this.willHandlers.delete(handler);
  }

  cancel(id: string): boolean {
    this.record("downloads.cancel", id);
    if (this.states.get(id) !== "progress") return false;
    this.states.set(id, "canceled");
    return true;
  }

  /** 测试辅助：模拟 will-download + start。 */
  start(url: string, suggestedFilename: string, totalBytes = 100): string {
    const id = `dl-${this.nextId++}`;
    let savePath = join(this.dir, basename(suggestedFilename));
    const pending: PendingDownload = {
      id,
      url,
      suggestedFilename,
      totalBytes,
      setSavePath: (path) => {
        savePath = path;
      },
      cancel: () => {
        this.states.set(id, "canceled");
      },
    };
    for (const handler of this.willHandlers) handler(pending);
    this.paths.set(id, savePath);
    this.states.set(id, "progress");
    this.emit({
      phase: "start",
      id,
      url,
      filename: basename(savePath),
      path: savePath,
      totalBytes,
      receivedBytes: 0,
      state: "progress",
      startedAt: Date.now(),
    });
    return id;
  }

  update(id: string, receivedBytes: number, totalBytes = 0): void {
    const path = this.paths.get(id) ?? "";
    const event: DownloadEvent = {
      phase: "update",
      id,
      url: "",
      filename: basename(path),
      path,
      totalBytes,
      receivedBytes,
      state: "progress",
      startedAt: 0,
    };
    this.emit(event);
  }

  finish(id: string, state: DownloadState = "completed", error?: string): void {
    this.states.set(id, state);
    const path = this.paths.get(id) ?? "";
    this.emit({
      phase: "done",
      id,
      url: "",
      filename: basename(path),
      path,
      totalBytes: 0,
      receivedBytes: 0,
      state,
      error,
      startedAt: 0,
    });
  }

  emit(event: DownloadEvent): void {
    for (const handler of this.handlers) handler(event);
  }
}

/** 假窗口壳：记录调用，可按需编排 resize/devtools。 */
class FakeWindow implements WindowDriver {
  private open = true;

  constructor(
    private readonly record: (method: string, args: unknown) => void,
    private readonly options: FakeDriverOptions,
  ) {}

  isOpen(): boolean {
    return this.open;
  }

  focus(): void {
    this.record("window.focus", undefined);
  }

  async resize(width: number, height: number): Promise<ResizeResult> {
    this.record("window.resize", { width, height });
    if (this.options.resize) return this.options.resize(width, height);
    const cw = Math.max(width, 360);
    const ch = Math.max(height, 360);
    return {
      content: { w: cw, h: ch },
      window: { w: cw, h: ch + 72 },
      clamped: cw !== width || ch !== height,
      screenClamped: false,
    };
  }

  async devtools(action: "open" | "close" | "toggle"): Promise<DevtoolsResult> {
    this.record("window.devtools", action);
    if (this.options.devtools) return this.options.devtools(action);
    return { open: action !== "close", supported: true };
  }

  async notice(message: string, type: string): Promise<void> {
    this.record("window.notice", { message, type });
  }

  /** 测试辅助：模拟窗口关闭。 */
  markClosed(): void {
    this.open = false;
  }
}

/** 假设备/UA 原语。 */
class FakeMedia implements MediaDriver {
  constructor(
    private readonly record: (method: string, args: unknown) => void,
    private readonly options: FakeDriverOptions,
  ) {}

  presets(): DevicePreset[] {
    return this.options.devices ?? [
      { name: "iphone-13", width: 390, height: 844, ua: "iphone-ua" },
      { name: "desktop-720p", width: 1024, height: 720, ua: null },
    ];
  }

  async applyDevice(name: string): Promise<DeviceApplyResult> {
    this.record("media.applyDevice", name);
    if (this.options.applyDevice) return this.options.applyDevice(name);
    const preset = this.presets().find((entry) => entry.name === name);
    if (!preset) throw new Error(`unknown device: ${name}`);
    return {
      device: preset.name,
      width: preset.width,
      height: preset.height,
      content: { w: preset.width, h: preset.height },
      window: { w: preset.width, h: preset.height + 72 },
      ua: preset.ua ?? "(default)",
      uaReset: preset.ua === null,
      screenClamped: false,
    };
  }

  async setUserAgent(ua: string): Promise<void> {
    this.record("media.setUserAgent", ua);
  }
}

/** 假注入原语：记录求值并允许测试主动触发加载事件。 */
class FakeInject {
  private readonly handlers = new Set<(event: PageLoadEvent) => void>();

  constructor(
    private readonly record: (method: string, args: unknown) => void,
    private readonly options: FakeDriverOptions,
  ) {}

  onPageLoad(handler: (event: PageLoadEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  emitLoad(tab: number, url: string): void {
    for (const handler of [...this.handlers]) handler({ tab, url });
  }

  async evaluateInTab(tabId: number, script: string, opts?: EvalOptions): Promise<Json> {
    this.record("inject.evaluate", { tabId, script, opts });
    if (this.options.injectEvaluate) return this.options.injectEvaluate(tabId, script, opts);
    return { ok: true } as Json;
  }
}
