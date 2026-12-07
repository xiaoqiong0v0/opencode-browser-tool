import type { ConsoleEvent, Driver, Json } from "../shared/types.js";

interface StoredItem {
  type: "console" | "exception";
  level: string;
  text: string;
  count: number;
  phase: string;
  source: string;
  tab: number;
  timestamp: number;
}

export interface ConsoleStore {
  /** 清空缓冲（close-session 与显式 clear 共用）。 */
  clear(): void;
  /** 读取并按参数过滤/分组；返回稳定结构。 */
  read(args: Record<string, unknown>): Json;
  /** 当前条目数（诊断用）。 */
  size(): number;
}

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 500;
const DEFAULT_CAP = 2000;
const BURST_WINDOW_MS = 2000;

function toPositiveInt(raw: unknown, fallback: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function normalizeType(raw: unknown): string {
  const type = String(raw ?? "all").toLowerCase();
  if (!type || type === "all") return "all";
  if (type === "warning") return "warn";
  if (["error", "warn", "log", "info", "debug", "exceptions"].includes(type)) return type;
  throw new Error(`unknown type: ${type} (all/error/warning/log/info/debug/exceptions)`);
}

function normalizeGroup(raw: unknown): string {
  const group = String(raw ?? "burst");
  if (!group || group === "burst") return "burst";
  if (group === "none" || group === "key") return group;
  throw new Error(`unknown group: ${group} (burst/none)`);
}

function matchesType(item: StoredItem, type: string): boolean {
  if (type === "all") return true;
  if (type === "exceptions") return item.type === "exception";
  return item.level === type;
}

function groupItems(items: StoredItem[], group: string): StoredItem[] {
  if (group === "none") return items;
  const output: StoredItem[] = [];
  for (const item of items) {
    const previous = output[output.length - 1];
    if (
      previous &&
      previous.type === item.type &&
      previous.level === item.level &&
      previous.text === item.text &&
      item.timestamp - previous.timestamp <= BURST_WINDOW_MS
    ) {
      previous.count += 1;
      previous.timestamp = item.timestamp;
      continue;
    }
    output.push({ ...item });
  }
  return output;
}

/**
 * console 缓冲：只订阅 Driver 事件、做过滤/分组/上限，不接触引擎。
 * 预算为条目数上限；超出丢最旧并累计 dropped。
 */
export function createConsoleStore(driver: Driver, cap = DEFAULT_CAP): ConsoleStore {
  const items: StoredItem[] = [];
  let dropped = 0;
  driver.events.subscribe((event) => {
    if (event.type === "load") return;
    const consoleEvent = event as ConsoleEvent;
    items.push({
      type: consoleEvent.type,
      level: consoleEvent.level,
      text: consoleEvent.text,
      count: 1,
      phase: "load",
      source: consoleEvent.source ?? consoleEvent.type,
      tab: 0,
      timestamp: consoleEvent.timestamp,
    });
    while (items.length > cap) {
      items.shift();
      dropped += 1;
    }
  });

  return {
    clear(): void {
      items.length = 0;
      dropped = 0;
    },
    size(): number {
      return items.length;
    },
    read(args: Record<string, unknown>): Json {
      const type = normalizeType(args.type);
      const group = normalizeGroup(args.group);
      const search = typeof args.search === "string" ? args.search.toLowerCase() : "";
      const phase = typeof args.phase === "string" && args.phase ? args.phase : "";
      const tab = args.tab === undefined || args.tab === null ? null : toPositiveInt(args.tab, 0);
      const limit = Math.min(toPositiveInt(args.limit, DEFAULT_LIMIT), MAX_LIMIT);
      const clear = args.clear === true;

      const filtered = items.filter((item) => {
        if (!matchesType(item, type)) return false;
        if (search && !item.text.toLowerCase().includes(search)) return false;
        if (phase && item.phase !== phase) return false;
        if (tab !== null && item.tab !== tab) return false;
        return true;
      });
      const grouped = groupItems(filtered, group);
      const selected = grouped.slice(-limit);
      const total = grouped.length;
      const bytes = selected.reduce((sum, item) => sum + Buffer.byteLength(item.text, "utf8"), 0);
      const response: Json = {
        items: selected.map((item) => ({
          type: item.type,
          level: item.level,
          text: item.text,
          count: item.count,
          phase: item.phase,
          source: item.source,
          tab: item.tab,
        })),
        logs: selected.map((item) => `[${item.level}] ${item.text}`),
        dropped,
        bytes,
        total,
        limit,
        type,
        search,
        group,
        phase,
        clear,
      };
      if (clear) {
        items.length = 0;
        dropped = 0;
      }
      return response;
    },
  };
}
