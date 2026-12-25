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
  /** 该标签是否正在加载（工具栏刷新按钮据此显示停止按钮）。 */
  loading?: boolean;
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
  /** 停止当前加载（工具栏刷新按钮在加载中变为停止按钮）。 */
  stop(): Promise<void>;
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

/** 拖拽原语选项（超时/取消与其它 Driver 命令同口径）。 */
export interface DragOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 拖拽原语：拦截式 HTML5 DnD（CDP `Input.setInterceptDrags` / `Input.dispatchDragEvent`）。 */
export interface DragDriver {
  /** 开关拦截式拖拽；关闭幂等，并清空未消费的拦截数据。 */
  setIntercept(enabled: boolean, opts?: DragOptions): Promise<void>;
  /**
   * 等待下一次 `Input.dragIntercepted` 的原样 `data`。
   * 订阅在 `setIntercept(true)` 时建立，事件可早于本方法到达；超时/取消抛错。
   */
  waitForIntercepted(timeoutMs: number, signal?: AbortSignal): Promise<Json>;
  /** 派发 `dragEnter` / `dragOver` / `drop`（协议里没有 `dragDrop`）。 */
  dispatch(
    type: "dragEnter" | "dragOver" | "drop",
    x: number,
    y: number,
    data: Json,
    opts?: DragOptions,
  ): Promise<void>;
}

/** 触摸事件类型（CDP `Input.dispatchTouchEvent` 口径）。 */
export type TouchEventType = "touchStart" | "touchMove" | "touchEnd" | "touchCancel";

/** 触摸点（radius/force 缺省由 Ops 补齐）。 */
export interface TouchPointInput {
  id: number;
  x: number;
  y: number;
  radius?: number;
  force?: number;
}

/** 触摸原语：CDP 触摸仿真 + dispatchTouchEvent；导航后仿真缓存自动失效。 */
export interface TouchDriver {
  dispatch(type: TouchEventType, points: TouchPointInput[], opts?: DragOptions): Promise<void>;
  /** 让仿真缓存失效（导航/关页）；下次 dispatch 重新启用。 */
  invalidate(): void;
}

/** 目标（页面本身 + 子 frame）。 */
export interface TargetDriver {
  input: InputDriver;
  viewport: ViewportDriver;
  frames: FrameDriver;
  files: FileDriver;
  drag: DragDriver;
  touch: TouchDriver;
  evaluate(script: string, opts?: EvalOptions): Promise<Json>;
  screenshot(opts?: ScreenshotOptions): Promise<Uint8Array>;
  navigate(url: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<NavigateResult>;
  accessibility(opts?: AxOptions): Promise<AxNode>;
  /** 当前目标的 history 原语（无历史时抛错）。 */
  history: HistoryDriver;
}

/** 内容区（视口）尺寸，逻辑像素。 */
export interface Size {
  w: number;
  h: number;
}

/** resize 结果：content=视口、window=含工具栏的窗口尺寸。 */
export interface ResizeResult {
  content: Size;
  window: Size;
  /** 是否被内容区下限（360×360）钳制。 */
  clamped: boolean;
  /** 是否被屏幕工作区钳制。 */
  screenClamped: boolean;
}

/** DevTools 开关结果；supported=false 表示该平台无法真正关闭。 */
export interface DevtoolsResult {
  open: boolean;
  supported: boolean;
}

/** 窗口壳原语：只做窗口/视图控制，不承载命令语义。 */
export interface WindowDriver {
  isOpen(): boolean;
  focus(): void;
  /** 按内容区尺寸调整窗口（窗口高 = 内容高 + 工具栏）。 */
  resize(width: number, height: number, opts?: { signal?: AbortSignal }): Promise<ResizeResult>;
  /** 打开/关闭/切换开发者工具；与 CDP attach 冲突由实现内部处理。 */
  devtools(action: "open" | "close" | "toggle"): Promise<DevtoolsResult>;
  /** 向宿主视图投递一条提示（message + type），不解析文案。 */
  notice(message: string, type: string): Promise<void>;
}

/** 设备预设：内容区（视口）尺寸 + UA；null UA 表示恢复默认。 */
export interface DevicePreset {
  name: string;
  width: number;
  height: number;
  /** null 表示恢复默认 UA。 */
  ua: string | null;
}

/** 设备应用结果。 */
export interface DeviceApplyResult {
  device: string;
  width: number;
  height: number;
  content: Size;
  window: Size;
  ua: string;
  /** 本次是否把 UA 恢复成默认。 */
  uaReset: boolean;
  screenClamped: boolean;
}

/** 媒体/设备原语：设备预设、UA 覆盖、权限放行由实现负责。 */
export interface MediaDriver {
  presets(): DevicePreset[];
  applyDevice(name: string): Promise<DeviceApplyResult>;
  /** 覆盖后续请求与 navigator.userAgent 的 UA。 */
  setUserAgent(ua: string): Promise<void>;
}

/** 页面加载完成事件（注入规则触发点）。 */
export interface PageLoadEvent {
  tab: number;
  url: string;
}

/** 注入规则原语：加载完成订阅 + 指定 tab 求值。 */
export interface PageLoadDriver {
  onPageLoad(handler: (event: PageLoadEvent) => void): () => void;
  evaluateInTab(tabId: number, script: string, opts?: EvalOptions): Promise<Json>;
}

/** 模拟麦克风启动配置（启动开关，重启生效）。 */
export interface FakeAudioConfig {
  kind: "tone" | "seq" | "dtmf" | "noise" | "audio" | "ambient" | "stop";
  freq?: number;
  durMs?: number;
  notes?: Json;
  digits?: string;
  data?: string;
  loop?: boolean;
}

/** 模拟摄像头启动配置（启动开关，重启生效）。 */
export interface FakeVideoConfig {
  kind: "image" | "video" | "auto" | "stop";
  data?: string;
  url?: string;
  loop?: boolean;
}

/** Driver 唯一引擎入口。 */
export interface Driver {
  target(): TargetDriver;
  readonly events: DriverEventSource;
  readonly tabs: TabDriver;
  readonly downloads: DownloadDriver;
  /** 当前激活标签的 history 原语。 */
  readonly history: HistoryDriver;
  /** 窗口壳原语（尺寸/可见性/DevTools/提示）。 */
  readonly window: WindowDriver;
  /** 设备预设与 UA 原语。 */
  readonly media: MediaDriver;
  /** 注入规则触发与执行原语。 */
  readonly pages: PageLoadDriver;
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
  "drag",
  "touch",
  "tap",
  "swipe",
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
  "stop",
  "resize",
  "set-device",
  "custom-user-agent",
  "devtools",
  "show-notification",
  "inject",
  "fake-audio",
  "fake-video",
] as const;

export type OpsCommand = (typeof OPS_COMMANDS)[number];

/** 批注记录类型：元素批注 / 区域截图。 */
export type AnnotationRecordType = "annotate" | "screenshot";

/** 记录矩形：视口 CSS 像素 `[x, y, w, h]`（与 1.x 序列化口径一致）。 */
export type AnnotationRect = [number, number, number, number];

/**
 * 批注/截图记录（业务真源在 Ops；图片以 base64 存内存）。
 *
 * `sent` 只标记不改内容：发送后 list_records / read_record_content 仍可读取。
 */
export interface AnnotationRecord {
  index: number;
  type: AnnotationRecordType;
  url: string;
  selector: string;
  rect: AnnotationRect;
  note: string;
  /** PNG base64（仅截图记录有值）；只在 `includeImages` 时出现在响应里。 */
  image?: string;
  sent: boolean;
}

/** 面板/覆盖层共用的模式与面板状态。 */
export interface AnnotateViewState {
  annotate: boolean;
  shot: boolean;
  panel_open: boolean;
}

/** 覆盖层元素命中结果（唯一来源是 Ops 的 elementFromPoint 求值）。 */
export interface ElementHit {
  selector: string;
  rect: AnnotationRect;
  tag?: string;
}

/** /api/status 的最小兼容形状。 */
export interface StatusPayload {
  open: boolean;
  url: string;
  ready: boolean;
  port: number;
  title?: string;
  tabs?: number;
  installing?: Record<string, never>;
  /** 初始建窗/Driver 失败原因；正常时为 undefined。 */
  error?: string;
}
