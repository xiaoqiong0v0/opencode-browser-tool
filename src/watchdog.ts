// bt-shell 看门狗:周期只读探测实例,连续失败后记录现场并交由 client 既有回收逻辑处理。
// 日志统一走 src/logger.ts 的共享 logger;定时器 unref,不拖住插件进程退出。
// 注:共享 logger 只提供 info/error,没有 warn,故非致命现场(如附着实例无响应)也用 error 记录。
import { log } from "./logger.js";
import {
  isStarting,
  listInstances,
  markInstanceDead,
  probeStatus,
  type ShellInstance,
} from "./client.js";

/** 探测周期(ms) */
export const WATCHDOG_INTERVAL_MS = 15_000;
/** 单次探测超时(ms) */
export const WATCHDOG_PROBE_TIMEOUT_MS = 2_000;
/** 连续失败多少次才判定实例不可用(避免单次抖动误杀) */
export const WATCHDOG_FAIL_THRESHOLD = 2;
/** 每 sid 环形保留的最近命令条数 */
export const COMMAND_HISTORY_LIMIT = 8;
/** 单条命令写日志时最多保留的字符数(防超长脚本/文本撑爆日志) */
export const COMMAND_SNAPSHOT_MAX_CHARS = 80;
/** 一条日志里 `last=` 片段的总字符上限 */
export const COMMAND_SNAPSHOT_TOTAL_MAX_CHARS = 400;
/** 敏感参数的值在日志里的占位符 */
export const REDACTED_PLACEHOLDER = "<redacted>";
/** 需要脱敏的参数:日志里只保留参数名,值一律替换为占位符 */
const SENSITIVE_FLAGS = ["--value", "--script", "--token", "--password"];

/** 看门狗对单次探测结果的处置 */
export type WatchdogDecision = "wait" | "kill" | "warn";

/**
 * 纯决策函数(无副作用,便于单测)。
 * - 启动中的会话:跳过(启动/就绪过程本来就可能短暂不可达);
 * - 失败次数未达阈值:继续等;
 * - 附着模式:外部 shell 不归插件管,只告警不杀;
 * - 已达阈值:判定死亡,交由 `markInstanceDead` 回收。
 */
export function decide(fails: number, isAttach: boolean, isStarting: boolean): WatchdogDecision {
  if (isStarting) return "wait";
  if (fails < WATCHDOG_FAIL_THRESHOLD) return "wait";
  return isAttach ? "warn" : "kill";
}

/** 一条已记录的命令(时间戳 + 原文) */
export interface RecordedCommand {
  ts: number;
  text: string;
}

/** 每 sid 一份命令环形缓冲(单线程事件循环,直接数组即可) */
const commands = new Map<string, RecordedCommand[]>();
/** 实例键(baseUrl 在进程内唯一)→ 连续探测失败次数 */
const failsByInstance = new Map<string, number>();
/** 已告警过的附着实例(避免每轮重复刷日志) */
const warnedInstances = new Set<string>();

/** 记录一次工具调用的命令原文(每 sid 只保留最近 `COMMAND_HISTORY_LIMIT` 条,仅内存)。 */
export function recordCommand(sid: string, text: string): void {
  const key = sid || "default";
  const list = commands.get(key) ?? [];
  list.push({ ts: Date.now(), text });
  if (list.length > COMMAND_HISTORY_LIMIT) list.splice(0, list.length - COMMAND_HISTORY_LIMIT);
  commands.set(key, list);
}

/** 脱敏敏感参数:只保留参数名,值替换为占位符(兼容 `--flag v` / `--flag=v` / `--flag="v"`)。 */
function redactSensitive(text: string): string {
  let out = text;
  for (const flag of SENSITIVE_FLAGS) {
    const re = new RegExp(`(${flag})(=|\\s+)(?:"[^"]*"|'[^']*'|[^\\s"']+)`, "gi");
    out = out.replace(re, `$1$2${REDACTED_PLACEHOLDER}`);
  }
  return out;
}

/** 把单条命令压成日志安全的短片段:先脱敏,再按单条上限截断(截断处补 `…`)。 */
function condenseCommand(text: string): string {
  const redacted = redactSensitive(text);
  if (redacted.length <= COMMAND_SNAPSHOT_MAX_CHARS) return redacted;
  return `${redacted.slice(0, COMMAND_SNAPSHOT_MAX_CHARS - 1)}…`;
}

/** 取某会话的命令记录(旧→新;返回脱敏+截断后的副本,供日志/诊断与单测)。 */
export function getRecentCommands(sid: string): RecordedCommand[] {
  return (commands.get(sid || "default") ?? []).map((c) => ({ ...c, text: condenseCommand(c.text) }));
}

/** 清掉某会话的命令记录(会话删除/回收时调用,避免 Map 无限增长)。 */
export function forgetCommands(sid: string): void {
  commands.delete(sid || "default");
}

/** 实例键:baseUrl 含端口,进程内唯一 */
function instanceKey(inst: ShellInstance): string {
  return `${inst.sid}|${inst.baseUrl}`;
}

/** 把最近命令拼成日志片段(旧→新,`cmd1 <- cmd2`;已脱敏,单条/总量均截断) */
export function formatLastCommands(sid: string): string {
  const list = getRecentCommands(sid);
  if (list.length === 0) return "(none)";
  const joined = list.map((c) => c.text).join(" <- ");
  if (joined.length <= COMMAND_SNAPSHOT_TOTAL_MAX_CHARS) return joined;
  return `${joined.slice(0, COMMAND_SNAPSHOT_TOTAL_MAX_CHARS - 1)}…`;
}

/** 一次轮询:只读探测 + 达阈值后走既有 `markInstanceDead`,不自行终止进程。 */
async function pollOnce(): Promise<void> {
  const instances = listInstances();
  const aliveKeys = new Set<string>();

  for (const { sid, inst } of instances) {
    const key = instanceKey(inst);
    aliveKeys.add(key);

    // 启动中的实例既不探测也不计数:启动/就绪过程本来就可能短暂不可达,
    // 提前跳过可避免启动结束后带着累积失败计数误杀。
    if (isStarting(sid)) continue;

    let ok = false;
    try {
      // 探测必须吞掉一切异常并视为失败,绝不能因看门狗自身抛错影响插件
      ok = (await probeStatus(WATCHDOG_PROBE_TIMEOUT_MS, sid)) != null;
    } catch {
      ok = false;
    }
    if (ok) {
      failsByInstance.delete(key);
      warnedInstances.delete(key);
      continue;
    }

    const fails = (failsByInstance.get(key) ?? 0) + 1;
    failsByInstance.set(key, fails);
    const action = decide(fails, inst.attach, false);

    if (action === "kill") {
      failsByInstance.delete(key);
      warnedInstances.delete(key);
      log.error(
        `[watchdog] instance unresponsive pid=${inst.proc?.pid ?? "?"} port=${inst.port} fails=${fails} last=${formatLastCommands(sid)}`,
      );
      try {
        await markInstanceDead(sid, inst);
      } catch (e) {
        log.error(`[watchdog] failed to reap instance sid=${sid} port=${inst.port}`, e as Error);
      }
    } else if (action === "warn") {
      // 附着实例不 kill;同一实例只告警一次,恢复后随失败计数一起清标记
      if (warnedInstances.has(key)) continue;
      warnedInstances.add(key);
      log.error(
        `[watchdog] instance unresponsive pid=${inst.proc?.pid ?? "?"} port=${inst.port} fails=${fails} last=${formatLastCommands(sid)} (attach mode; not killed)`,
      );
    }
  }

  // 实例已离开注册表 → 清掉残留计数/告警标记
  for (const key of [...failsByInstance.keys()]) if (!aliveKeys.has(key)) failsByInstance.delete(key);
  for (const key of [...warnedInstances]) if (!aliveKeys.has(key)) warnedInstances.delete(key);
}

/** 下一次调度句柄(只保留一个,避免 stop/start 竞态叠出两个定时器) */
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let stopped = true;

/** 安排下一轮(递归调度:本轮结束后再排,天然不重叠);`delay` 默认一个周期 */
function schedule(delay = WATCHDOG_INTERVAL_MS): void {
  if (stopped || timer) return;
  timer = setTimeout(() => {
    void tick();
  }, delay);
  timer.unref();
}

async function tick(): Promise<void> {
  timer = null;
  if (stopped || running) return;
  running = true;
  try {
    await pollOnce();
  } catch (e) {
    log.error("[watchdog] poll failed", e as Error);
  } finally {
    running = false;
    schedule();
  }
}

/** 启动看门狗(幂等;`BT_WATCHDOG=off` 时禁用,默认开启)。首轮立即探测 */
export function startWatchdog(): void {
  if (!stopped) return; // 已在运行(含探测进行中)
  if ((process.env.BT_WATCHDOG ?? "").trim().toLowerCase() === "off") return;
  stopped = false;
  schedule(0);
}

/** 停止看门狗(幂等;进行中的探测不打断,但不再调度下一轮)。 */
export function stopWatchdog(): void {
  stopped = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
