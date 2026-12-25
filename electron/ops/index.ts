import { AppError } from "../shared/errors.js";
import {
  OPS_COMMANDS,
  type Driver,
  type Json,
  type LoggerLike,
  type OpsCommand,
  type OpsContext,
} from "../shared/types.js";
import { createAnnotateStore, type AnnotateStore } from "./annotate.js";
import { click } from "./click.js";
import { createDownloadStore, type DownloadStore } from "./downloads.js";
import { drag } from "./drag.js";
import { createAnnotationRecordStore, type AnnotationRecordStore } from "./records.js";
import { customUserAgent, setDevice } from "./device.js";
import {
  accessibility,
  dropdownOptions,
  elementState,
  visibleHtml,
  waitForSelector,
} from "./dom.js";
import { evaluate } from "./evaluate.js";
import { assertResponse, expectResponse } from "./expect.js";
import { iframeClick, iframeFill } from "./iframe.js";
import { clear, fill, hover, pressKey, scroll, scrollToElement, select, typeText } from "./input.js";
import { createInjectStore, type InjectStore } from "./inject.js";
import { createLogStore, type LogsConfig, type LogStore } from "./logs.js";
import { fakeAudio, fakeVideo, type MediaStartup } from "./media.js";
import { goBack, goForward, navigate, reload, stop } from "./navigate.js";
import { screenshot } from "./screenshot.js";
import { clickAndSwitchTab, closeTab, listTabs, newTab, switchTab } from "./tabs.js";
import { swipe, tap, touch } from "./touch.js";
import { uploadFile, type UploadRoots } from "./upload.js";
import { visibleText } from "./visible-text.js";
import { devtools, resize, showNotification } from "./window.js";

export interface OpsRuntime {
  execute(command: OpsCommand, args: Record<string, unknown>, signal?: AbortSignal): Promise<Json>;
  readonly logs: LogStore;
  readonly downloads: DownloadStore;
  readonly inject: InjectStore;
  /** 批注/截图记录仓（面板/覆盖层/工具共用同一份业务真源）。 */
  readonly records: AnnotationRecordStore;
  /** 批注/截图模式状态机与元素命中。 */
  readonly annotate: AnnotateStore;
  /** 关闭会话：释放日志缓冲 + 强制落盘下载历史 + 退出批注/截图模式。 */
  closeSession(): Json;
}

export interface OpsOptions {
  /** upload_file 允许的根目录与相对路径基准；缺省不做边界校验（仅单测）。 */
  uploadRoots?: UploadRoots;
  /** 日志缓冲配置（单测可覆盖；缺省读环境变量）。 */
  logsConfig?: LogsConfig;
  /** 命令行 `--download-dir`（优先级高于会话持久化目录）。 */
  downloadDir?: string;
  /** 启动时已生效的媒体开关配置（fake_audio/fake_video 判断是否 active）。 */
  media?: MediaStartup;
}

const TIMEOUT_MIN_MS = 100;
const TIMEOUT_MAX_MS = 60_000;

/** 参与 phase=action:<cmd> 归因的命令（查询类不参与，避免噪声）。 */
const ACTION_COMMANDS: ReadonlySet<OpsCommand> = new Set([
  "click",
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
  "upload-file",
  "iframe-click",
  "iframe-fill",
  "scroll",
  "scroll-to-element",
  "wait-for-selector",
  "click-switch-tab",
]);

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
  const logs = createLogStore(driver, { config: options.logsConfig, clock: context.clock });
  const downloads = createDownloadStore(driver.downloads, context.dataDir, logger, {
    commandLineDir: options.downloadDir,
  });
  const inject = createInjectStore({
    driver,
    dataDir: context.dataDir,
    logger,
    clock: context.clock,
  });
  const records = createAnnotationRecordStore();
  const annotate = createAnnotateStore({ driver, records });
  const roots = options.uploadRoots;

  const handlers: Record<OpsCommand, Handler> = {
    navigate: (args, timeoutMs, signal) => navigate(driver, args, timeoutMs, signal),
    screenshot: (args, timeoutMs, signal) => screenshot(driver, args, timeoutMs, signal),
    evaluate: (args, timeoutMs, signal) => evaluate(driver, args, timeoutMs, signal),
    click: (args, timeoutMs, signal) => click(driver, args, timeoutMs, signal),
    "visible-text": (args, timeoutMs, signal) => visibleText(driver, args, timeoutMs, signal),
    "console-logs": async (args) => logs.readConsole(args),
    fill: (args, timeoutMs, signal) => fill(driver, args, timeoutMs, signal),
    clear: (args, timeoutMs, signal) => clear(driver, args, timeoutMs, signal),
    select: (args, timeoutMs, signal) => select(driver, args, timeoutMs, signal),
    hover: (args, timeoutMs, signal) => hover(driver, args, timeoutMs, signal),
    drag: (args, timeoutMs, signal) => drag(driver, args, timeoutMs, signal),
    touch: (args, timeoutMs, signal) => touch(driver, args, timeoutMs, signal),
    tap: (args, timeoutMs, signal) => tap(driver, args, timeoutMs, signal),
    swipe: (args, timeoutMs, signal) => swipe(driver, args, timeoutMs, signal),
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
    tabs: async () => listTabs(driver),
    "tabs-new": async (args) => newTab(driver, args),
    "tabs-switch": async (args) => switchTab(driver, args),
    "tabs-close": async (args) => closeTab(driver, args),
    "click-switch-tab": (args, timeoutMs, signal) => clickAndSwitchTab(driver, args, timeoutMs, signal),
    "network-logs": async (args) => logs.readNetwork(args),
    "expect-response": async (args) => expectResponse(logs, args),
    "assert-response": async (args, _timeoutMs, signal) => assertResponse(logs, args, signal),
    downloads: async (args) => downloads.command(args),
    "download-dir": async (args) => downloads.dirCommand(args),
    "go-back": (_args, timeoutMs, signal) => goBack(driver, timeoutMs, signal),
    "go-forward": (_args, timeoutMs, signal) => goForward(driver, timeoutMs, signal),
    reload: (_args, timeoutMs, signal) => reload(driver, timeoutMs, signal),
    stop: () => stop(driver),
    resize: (args, timeoutMs, signal) => resize(driver, args, timeoutMs, signal),
    "set-device": (args) => setDevice(driver, args),
    "custom-user-agent": (args) => customUserAgent(driver, args),
    devtools: (args) => devtools(driver, args),
    "show-notification": (args) => showNotification(driver, args),
    inject: (args) => inject.command(args),
    "fake-audio": async (args) => fakeAudio(args, options.media, context.dataDir),
    "fake-video": async (args) => fakeVideo(args, options.media, context.dataDir),
  };

  function activeTabId(): number {
    const active = driver.tabs.list().find((tab) => tab.active);
    return active?.id ?? 0;
  }

  return {
    logs,
    downloads,
    inject,
    records,
    annotate,
    closeSession(): Json {
      logs.clearAll();
      downloads.closeSession();
      inject.close();
      annotate.reset();
      return { closed: true };
    },
    async execute(command: OpsCommand, args: Record<string, unknown>, signal?: AbortSignal): Promise<Json> {
      const handler = handlers[command];
      if (!handler) throw new AppError("not_found", `unknown command: ${command}`, 404);
      const timeoutMs = resolveTimeout(args, context.defaultTimeoutMs);
      // 已取消的请求不再进入页面执行。
      if (signal?.aborted) throw new AppError("canceled", `command canceled: ${command}`, 200);
      logger.debug(`execute ${command}`);
      const action = ACTION_COMMANDS.has(command) ? logs.beginAction(activeTabId(), command) : null;
      try {
        return await handler(args, timeoutMs, signal);
      } finally {
        if (action) logs.endAction(action);
      }
    },
  };
}
