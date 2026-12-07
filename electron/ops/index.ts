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
import { evaluate } from "./evaluate.js";
import { navigate } from "./navigate.js";
import { screenshot } from "./screenshot.js";
import { visibleText } from "./visible-text.js";

export interface OpsRuntime {
  execute(command: OpsCommand, args: Record<string, unknown>, signal?: AbortSignal): Promise<Json>;
  readonly consoleStore: ConsoleStore;
}

const TIMEOUT_MIN_MS = 100;
const TIMEOUT_MAX_MS = 60_000;

function resolveTimeout(args: Record<string, unknown>, fallback: number): number {
  const raw = Number(args.timeout);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(Math.max(Math.floor(raw), TIMEOUT_MIN_MS), TIMEOUT_MAX_MS);
}

/** 判断字符串是否为 P1 命令（路由层用于拒绝未注册命令）。 */
export function isOpsCommand(value: string): value is OpsCommand {
  return (OPS_COMMANDS as readonly string[]).includes(value);
}

/**
 * 创建 Ops 运行时。只依赖 Driver 接口与 shared 类型，单测可注入假 Driver。
 */
export function createOps(context: OpsContext): OpsRuntime {
  const driver: Driver = context.driver;
  const logger: LoggerLike = context.logger;
  const consoleStore = createConsoleStore(driver);

  const handlers: Record<
    OpsCommand,
    (args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) => Promise<Json>
  > = {
    navigate: (args, timeoutMs, signal) => navigate(driver, args, timeoutMs, signal),
    screenshot: (args, timeoutMs, signal) => screenshot(driver, args, timeoutMs, signal),
    evaluate: (args, timeoutMs, signal) => evaluate(driver, args, timeoutMs, signal),
    click: (args, timeoutMs, signal) => click(driver, args, timeoutMs, signal),
    "visible-text": (args, timeoutMs, signal) => visibleText(driver, args, timeoutMs, signal),
    "console-logs": async (args) => consoleStore.read(args),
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
