/**
 * 2.0 分层共享的纯类型契约。
 *
 * 本文件只允许出现类型与常量，不放状态、不调引擎、不碰 DOM/文件系统。
 * Driver 接口也在这里定义：Ops 只依赖该接口，测试进程因此不必加载 Electron。
 */

/** JSON 可序列化值（CDP returnByValue 的结果口径）。 */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

/** 字符串键对象（代替 Record，避免 Driver 层出现领域词误报）。 */
export type StringMap = { [key: string]: unknown };

/** 视口坐标点（CSS 像素）。 */
export interface Point {
  x: number;
  y: number;
}

/** 视口坐标矩形（CSS 像素）。 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 页面视口与非滚动坐标偏移。 */
export interface ViewportInfo {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
}

/** evaluate 的可选参数。 */
export interface EvalOptions {
  /** 默认 true：脚本返回 Promise 时等待其 settle。 */
  awaitPromise?: boolean;
  /** 默认 true：按值返回；否则只返回描述，P1 不使用。 */
  returnByValue?: boolean;
  /** 默认 true：允许脚本触发用户手势相关能力。 */
  userGesture?: boolean;
  /** 单次调用超时（毫秒）。 */
  timeoutMs?: number;
  /** 取消信号。 */
  signal?: AbortSignal;
}

/** 截图参数；clip 使用视口坐标。 */
export interface ScreenshotOptions {
  clip?: Rect;
  /** 元素大于视口时为 true，由 Driver 换算文档坐标并越界截取。 */
  beyondViewport?: boolean;
  format?: "png" | "jpeg";
  quality?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 鼠标事件（语义化，不含 CDP 命令名）。 */
export interface MouseEventInput {
  type: "mouseMoved" | "mousePressed" | "mouseReleased";
  x: number;
  y: number;
  button?: "none" | "left" | "right" | "middle";
  buttons?: number;
  clickCount?: number;
  modifiers?: number;
}

/** 滚轮事件（视口坐标 + 像素偏移）。 */
export interface WheelEventInput {
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
  modifiers?: number;
}

/** 可访问性树节点（与 1.x 输出同构：role/name/value/children）。 */
export interface AxNode {
  role: string;
  name?: string;
  value?: string;
  children?: AxNode[];
}

/** 可访问性树查询参数；selector 为空表示整页。 */
export interface AxOptions {
  selector?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 文件输入挂载参数。 */
export interface FileInputOptions {
  selector: string;
  files: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 子 frame 句柄：frameId + 内容原点（顶层视口坐标）。 */
export interface FrameOrigin {
  frameId: string;
  originX: number;
  originY: number;
}

/** 导航结果。 */
export interface NavigateResult {
  frameId?: string;
  loaderId?: string;
  url?: string;
  errorText?: string;
}

/** 引擎事件：console / exception / load。 */
export interface ConsoleEvent {
  type: "console" | "exception";
  level: string;
  text: string;
  timestamp: number;
  source?: string;
  url?: string;
  line?: number;
  /** 稳定 tab id（跨关闭不重用；Ops 日志缓冲按它归属）。 */
  tab?: number;
  /** 浏览器内部日志（violation/deprecation），默认不返回。 */
  internal?: boolean;
}

export interface LoadEvent {
  type: "load";
  url?: string;
  timestamp: number;
  tab?: number;
}

/** 主 frame 导航事件（用于 phase=load 归因）。 */
export interface NavigationEvent {
  type: "navigation";
  url?: string;
  timestamp: number;
  tab?: number;
}

/** CDP Network 事件归一化后的记录（Ops 只做过滤/聚合/脱敏）。 */
export interface NetworkEventData {
  type: "network";
  method: string;
  url: string;
  status: number;
  /** document→doc；xhr/fetch/script/image/font/other */
  resourceType: string;
  initiator: string;
  durationMs: number;
  failure?: string;
  timestamp: number;
  tab?: number;
  /** 请求头 + 响应头（原始值；脱敏由 Ops 出口做）。 */
  headers?: Array<[string, string]>;
}

export type DriverEvent = ConsoleEvent | LoadEvent | NavigationEvent | NetworkEventData;

/**
 * 页面标签共用的持久化 session 分区。
 *
 * 宿主页 `<webview partition>`、主进程下载采集（`session.fromPartition`）与
 * `will-attach-webview` 强制项必须一致，否则下载事件收不到。
 */
export const PAGE_PARTITION = "persist:bt-page";

/** 标签快照（0 基索引由数组顺序表达）。 */
export interface TabInfo {
  id: number;
  url: string;
  title: string;
  icon?: string;
  errored?: boolean;
  active: boolean;
}

/** 标签操作结果。 */
export interface TabResult {
  index: number;
  url: string;
}

/** 标签生命周期原语（Driver 层实现，Ops 只调用）。 */
export interface TabDriver {
  list(): TabInfo[];
  activeIndex(): number;
  /** 新建并激活，返回新索引。 */
  create(url: string): Promise<TabResult>;
  /** 切换（不重载）；索引越界抛错。 */
  switchTo(index: number): Promise<TabResult>;
  /** 关闭指定/当前标签；返回剩余数量与实际激活索引。 */
  closeTab(index?: number): Promise<{ closed: number; active: number; count: number }>;
  /** 等待标签数超过 previousCount（click_and_switch_tab 用），超时抛错。 */
  waitForNewTab(previousCount: number, timeoutMs: number, signal?: AbortSignal): Promise<TabResult>;
  /** 订阅标签关闭（ops 日志缓冲据此释放对应 tab）。 */
  onClosed(handler: (tabId: number) => void): () => void;
}

/** history 原语。 */
export interface HistoryDriver {
  back(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ url?: string }>;
  forward(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ url?: string }>;
  reload(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<{ url?: string }>;
}

export type DownloadState = "progress" | "completed" | "failed" | "canceled";

/** Driver 采集到的下载事件（终态 sticky 由 Ops 负责）。 */
export interface DownloadEvent {
  /** start：已确定落盘路径；update：进度；done：终态。 */
  phase: "start" | "update" | "done";
  id: string;
  url: string;
  filename: string;
  path: string;
  totalBytes: number;
  receivedBytes: number;
  state: DownloadState;
  error?: string;
  startedAt: number;
}

/** will-download 阶段的待定下载：Ops 决定唯一落盘路径。 */
export interface PendingDownload {
  id: string;
  url: string;
  suggestedFilename: string;
  totalBytes: number;
  setSavePath(path: string): void;
  cancel(): void;
}

/** 下载原语：只封装 Electron DownloadItem，不做历史/分组策略。 */
export interface DownloadDriver {
  directory(): string;
  defaultDirectory(): string;
  setDirectory(dir: string): void;
  subscribe(handler: (event: DownloadEvent) => void): () => void;
  onWillDownload(handler: (pending: PendingDownload) => void): () => void;
  cancel(id: string): boolean;
}

/** 事件源：订阅返回取消函数。 */
export interface DriverEventSource {
  subscribe(handler: (event: DriverEvent) => void): () => void;
}

/** 输入原语。 */
export interface InputDriver {
  mouse(event: MouseEventInput): Promise<void>;
  wheel(event: WheelEventInput): Promise<void>;
  insertText(text: string): Promise<void>;
  /** 按键名注入一次按下+抬起；无法识别的键名抛错。modifiers 为 CDP 位掩码。 */
  pressKey(name: string, modifiers?: number): Promise<void>;
}

/** 修饰键位掩码（与 CDP `modifiers` 同口径）。 */
export const MOD_ALT = 1;
export const MOD_CTRL = 2;
export const MOD_META = 4;
export const MOD_SHIFT = 8;

/** 视口原语。 */
export interface ViewportDriver {
  info(): Promise<ViewportInfo>;
}

/** 扁平 frame 信息（含主 frame）。 */
export interface FrameInfo {
  frameId: string;
  parentId?: string;
  url: string;
  name?: string;
}

/** frame 上下文原语：进入子 frame 执行、解析 iframe 选择器。 */
export interface FrameDriver {
  list(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<FrameInfo[]>;
  /**
   * 按 iframe 选择器（在主文档内求值）解析子 frame，
   * 并返回其内容盒原点（顶层视口坐标）。
   */
  resolve(selector: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<FrameOrigin>;
  evaluate(frameId: string, script: string, opts?: EvalOptions): Promise<Json>;
}

/** 文件输入原语。 */
export interface FileDriver {
  setInputFiles(opts: FileInputOptions): Promise<void>;
}

/** 目标（页面本身 + 子 frame）。 */
export interface TargetDriver {
  input: InputDriver;
  viewport: ViewportDriver;
  frames: FrameDriver;
  files: FileDriver;
  evaluate(script: string, opts?: EvalOptions): Promise<Json>;
  screenshot(opts?: ScreenshotOptions): Promise<Uint8Array>;
  navigate(url: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<NavigateResult>;
  accessibility(opts?: AxOptions): Promise<AxNode>;
  /** 当前目标的 history 原语（无历史时抛错）。 */
  history: HistoryDriver;
}

/** Driver 唯一引擎入口。 */
export interface Driver {
  target(): TargetDriver;
  readonly events: DriverEventSource;
  readonly tabs: TabDriver;
  readonly downloads: DownloadDriver;
  /** 当前激活标签的 history 原语。 */
  readonly history: HistoryDriver;
  isReady(): boolean;
  close(): Promise<void>;
}

/** Ops 可用的日志接口（shared/logger 提供实现）。 */
export interface LoggerLike {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

/** Ops 执行上下文。 */
export interface OpsContext {
  driver: Driver;
  logger: LoggerLike;
  clock: () => number;
  /** 命令默认超时（毫秒）。 */
  defaultTimeoutMs: number;
  /** 会话数据目录（下载历史/目录持久化；缺省仅单测）。 */
  dataDir?: string;
}

/** Ops 已注册命令（Tool 层命令名与 Ops 入口共用）。P2 第一批追加 16 条；第二批追加 13 条。 */
export const OPS_COMMANDS = [
  "navigate",
  "screenshot",
  "evaluate",
  "click",
  "visible-text",
  "console-logs",
  "fill",
  "clear",
  "select",
  "hover",
  "press-key",
  "type",
  "scroll",
  "scroll-to-element",
  "element-state",
  "dropdown-options",
  "iframe-click",
  "iframe-fill",
  "visible-html",
  "upload-file",
  "accessibility",
  "wait-for-selector",
  "tabs",
  "tabs-new",
  "tabs-switch",
  "tabs-close",
  "click-switch-tab",
  "network-logs",
  "expect-response",
  "assert-response",
  "downloads",
  "download-dir",
  "go-back",
  "go-forward",
  "reload",
] as const;

export type OpsCommand = (typeof OPS_COMMANDS)[number];

/** /api/status 的最小兼容形状。 */
export interface StatusPayload {
  open: boolean;
  url: string;
  ready: boolean;
  port: number;
  title?: string;
  tabs?: number;
  installing?: Record<string, never>;
}
