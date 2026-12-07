import { AppError } from "../shared/errors.js";
import {
  OPS_COMMANDS,
  type Driver,
  type Json,
  type LoggerLike,
  type OpsCommand,
  type OpsContext,
} from "../shared/types.js";
import { click } from "./click.js";
import { createConsoleStore, type ConsoleStore } from "./console-logs.js";
import {
  accessibility,
  dropdownOptions,
  elementState,
  visibleHtml,
  waitForSelector,
} from "./dom.js";
import { evaluate } from "./evaluate.js";
import { iframeClick, iframeFill } from "./iframe.js";
import { clear, fill, hover, pressKey, scroll, scrollToElement, select, typeText } from "./input.js";
import { navigate } from "./navigate.js";
import { screenshot } from "./screenshot.js";
import { uploadFile, type UploadRoots } from "./upload.js";
import { visibleText } from "./visible-text.js";

export interface OpsRuntime {
  execute(command: OpsCommand, args: Record<string, unknown>, signal?: AbortSignal): Promise<Json>;
  readonly consoleStore: ConsoleStore;
}

export interface OpsOptions {
  /** upload_file 允许的根目录与相对路径基准；缺省不做边界校验（仅单测）。 */
  uploadRoots?: UploadRoots;
}

const TIMEOUT_MIN_MS = 100;
const TIMEOUT_MAX_MS = 60_000;

function resolveTimeout(args: Record<string, unknown>, fallback: number): number {
  const raw = Number(args.timeout);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.max(Math.floor(raw), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);
}

/** 判断字符串是否为已注册命令（路由层用于拒绝未注册命令）。 */
export function isOpsCommand(value: string): value is OpsCommand {
  return (OPS_COMMANDS as readonly string[]).includes(value);
}

type Handler = (
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<Json>;

/**
 * 创建 Ops 运行时。只依赖 Driver 接口与 shared 类型，单测可注入假 Driver。
 */
export function createOps(context: OpsContext, options: OpsOptions = {}): OpsRuntime {
  const driver: Driver = context.driver;
  const logger: LoggerLike = context.logger;
  const consoleStore = createConsoleStore(driver);
  const roots = options.uploadRoots;

  const handlers: Record<OpsCommand, Handler> = {
    navigate: (args, timeoutMs, signal) => navigate(driver, args, timeoutMs, signal),
    screenshot: (args, timeoutMs, signal) => screenshot(driver, args, timeoutMs, signal),
    evaluate: (args, timeoutMs, signal) => evaluate(driver, args, timeoutMs, signal),
    click: (args, timeoutMs, signal) => click(driver, args, timeoutMs, signal),
    "visible-text": (args, timeoutMs, signal) => visibleText(driver, args, timeoutMs, signal),
    "console-logs": async (args) => consoleStore.read(args),
    fill: (args, timeoutMs, signal) => fill(driver, args, timeoutMs, signal),
    clear: (args, timeoutMs, signal) => clear(driver, args, timeoutMs, signal),
    select: (args, timeoutMs, signal) => select(driver, args, timeoutMs, signal),
    hover: (args, timeoutMs, signal) => hover(driver, args, timeoutMs, signal),
    "press-key": (args, timeoutMs, signal) => pressKey(driver, args, timeoutMs, signal),
    type: (args, timeoutMs, signal) => typeText(driver, args, timeoutMs, signal),
    scroll: (args, timeoutMs, signal) => scroll(driver, args, timeoutMs, signal),
    "scroll-to-element": (args, timeoutMs, signal) => scrollToElement(driver, args, timeoutMs, signal),
    "element-state": (args, timeoutMs, signal) => elementState(driver, args, timeoutMs, signal),
    "dropdown-options": (args, timeoutMs, signal) => dropdownOptions(driver, args, timeoutMs, signal),
    "iframe-click": (args, timeoutMs, signal) => iframeClick(driver, args, timeoutMs, signal),
    "iframe-fill": (args, timeoutMs, signal) => iframeFill(driver, args, timeoutMs, signal),
    "visible-html": (args, timeoutMs, signal) => visibleHtml(driver, args, timeoutMs, signal),
    "upload-file": (args, timeoutMs, signal) => uploadFile(driver, args, timeoutMs, signal, roots),
    accessibility: (args, timeoutMs, signal) => accessibility(driver, args, timeoutMs, signal),
    "wait-for-selector": (args, timeoutMs, signal) => waitForSelector(driver, args, timeoutMs, signal),
  };

  return {
    consoleStore,
    async execute(command: OpsCommand, args: Record<string, unknown>, signal?: AbortSignal): Promise<Json> {
      const handler = handlers[command];
      if (!handler) throw new AppError("not_found", `unknown command: ${command}`, 404);
      const timeoutMs = resolveTimeout(args, context.defaultTimeoutMs);
      // 已取消的请求不再进入页面执行。
      if (signal?.aborted) throw new AppError("canceled", `command canceled: ${command}`, 200);
      logger.debug(`execute ${command}`);
      return handler(args, timeoutMs, signal);
    },
  };
}
