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

/** 键盘事件；P1 只保留接口，命令不在本期注册。 */
export interface KeyEventInput {
  type: "keyDown" | "keyUp" | "char";
  key?: string;
  code?: string;
  text?: string;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
  modifiers?: number;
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
}

export interface LoadEvent {
  type: "load";
  url?: string;
  timestamp: number;
}

export type DriverEvent = ConsoleEvent | LoadEvent;

/** 事件源：订阅返回取消函数。 */
export interface DriverEventSource {
  subscribe(handler: (event: DriverEvent) => void): () => void;
}

/** 输入原语。 */
export interface InputDriver {
  mouse(event: MouseEventInput): Promise<void>;
  insertText(text: string): Promise<void>;
  key(event: KeyEventInput): Promise<void>;
}

/** 视口原语。 */
export interface ViewportDriver {
  info(): Promise<ViewportInfo>;
}

/** 目标（P1 只有页面本身，一个 target）。 */
export interface TargetDriver {
  input: InputDriver;
  viewport: ViewportDriver;
  evaluate(script: string, opts?: EvalOptions): Promise<Json>;
  screenshot(opts?: ScreenshotOptions): Promise<Uint8Array>;
  navigate(url: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<NavigateResult>;
}

/** Driver 唯一引擎入口。 */
export interface Driver {
  target(): TargetDriver;
  readonly events: DriverEventSource;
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
}

/** P1 注册的六条命令（Tool 层命令名与 Ops 入口共用）。 */
export const OPS_COMMANDS = [
  "navigate",
  "screenshot",
  "evaluate",
  "click",
  "visible-text",
  "console-logs",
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
