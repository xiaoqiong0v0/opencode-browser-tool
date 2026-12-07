import type {
  ConsoleEvent,
  Driver,
  DriverEvent,
  Json,
  NetworkEventData,
  TabInfo,
} from "../shared/types.js";

/** console 单条文本上限（4 KiB）。 */
export const CONSOLE_MSG_MAX = 4 * 1024;
/** network URL 上限（2 KiB）。 */
export const NETWORK_URL_MAX = 2 * 1024;
/** network headers 合计上限（32 KiB）。 */
export const NETWORK_HEADERS_MAX = 32 * 1024;
/** 截断后缀。 */
export const TRUNC_SUFFIX = "…[truncated]";
/** 动作窗口结束后保留时间。 */
const ACTION_GRACE_MS = 3_000;
/** 动作窗口硬上限。 */
const ACTION_MAX_MS = 60_000;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 500;

/** 运行期日志配置（默认 8 MiB / 2s，可用环境变量覆盖）。 */
export interface LogsConfig {
  consoleBytes: number;
  networkBytes: number;
  burstWindowMs: number;
}

function envMb(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(64 * 1024, Math.floor(value) * 1024 * 1024);
}

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw.trim());
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export function defaultLogsConfig(): LogsConfig {
  return {
    consoleBytes: envMb("BT_CONSOLE_BUFFER_MB", 8 * 1024 * 1024),
    networkBytes: envMb("BT_NETWORK_BUFFER_MB", 8 * 1024 * 1024),
    burstWindowMs: envMs("BT_NETWORK_BURST_MS", 2_000),
  };
}

/** 按字节上限截断（不切断多字节字符）。 */
export function truncateBytes(input: string, max: number): string {
  if (Buffer.byteLength(input, "utf8") <= max) return input;
  const keep = Math.max(0, max - Buffer.byteLength(TRUNC_SUFFIX, "utf8"));
  let end = Math.min(input.length, keep);
  while (end > 0 && Buffer.byteLength(input.slice(0, end), "utf8") > keep) end -= 1;
  return `${input.slice(0, end)}${TRUNC_SUFFIX}`;
}

interface ConsoleStored {
  kind: "console" | "exception";
  level: string;
  text: string;
  timestamp: number;
  phase: string;
  source: string;
  tab: number;
  internal: boolean;
  stack?: string;
  /** 全局插入序（跨 tab 淘汰最旧用；不随结果返回）。 */
  order: number;
}

interface NetworkStored {
  method: string;
  url: string;
  status: number;
  resourceType: string;
  initiator: string;
  durationMs: number;
  failure?: string;
  timestamp: number;
  phase: string;
  tab: number;
  headers: Array<[string, string]>;
  /** 全局插入序（跨 tab 淘汰最旧用；不随结果返回）。 */
  order: number;
}

interface BufferState<T> {
  entries: T[];
  bytes: number;
  dropped: number;
}

/**
 * 跨 tab 共享的字节预算：所有 tab 的同一类缓冲共用 `budget`，
 * 超预算时按全局插入顺序淘汰最旧条目，单 tab 不会各占一份预算。
 */
interface BufferPool {
  bytes: number;
  budget: number;
  order: number;
}

function createBuffer<T>(): BufferState<T> {
  return { entries: [], bytes: 0, dropped: 0 };
}

function pushBounded<T extends { order: number }>(
  pool: BufferPool,
  buffers: Map<number, BufferState<T>>,
  state: BufferState<T>,
  entry: T,
  sizeOf: (entry: T) => number,
): void {
  entry.order = pool.order++;
  state.entries.push(entry);
  const size = sizeOf(entry);
  state.bytes += size;
  pool.bytes += size;
  evictOldest(pool, buffers, sizeOf);
}

/** 预算超限时跨所有 tab 淘汰全局最旧条目（至少保留一条）。 */
function evictOldest<T extends { order: number }>(
  pool: BufferPool,
  buffers: Map<number, BufferState<T>>,
  sizeOf: (entry: T) => number,
): void {
  while (pool.bytes > pool.budget) {
    let victim: BufferState<T> | null = null;
    let total = 0;
    for (const buffer of buffers.values()) {
      total += buffer.entries.length;
      if (buffer.entries.length === 0) continue;
      if (!victim || buffer.entries[0].order < victim.entries[0].order) victim = buffer;
    }
    if (!victim || total <= 1) return;
    const removed = victim.entries.shift()!;
    const size = sizeOf(removed);
    victim.bytes = Math.max(0, victim.bytes - size);
    victim.dropped += 1;
    pool.bytes = Math.max(0, pool.bytes - size);
  }
}

/** 释放某个 tab 的缓冲时同步扣减共享预算。 */
function dropBuffer<T>(pool: BufferPool, buffers: Map<number, BufferState<T>>, tab: number): void {
  const state = buffers.get(tab);
  if (!state) return;
  pool.bytes = Math.max(0, pool.bytes - state.bytes);
  buffers.delete(tab);
}

function consoleSize(entry: ConsoleStored): number {
  return 32 + Buffer.byteLength(entry.level + entry.text + entry.phase + entry.source, "utf8");
}

function networkSize(entry: NetworkStored): number {
  return (
    64 +
    Buffer.byteLength(entry.method + entry.url + entry.resourceType + entry.initiator + entry.phase, "utf8") +
    (entry.failure ? Buffer.byteLength(entry.failure, "utf8") : 0) +
    entry.headers.reduce((sum, [key, value]) => sum + Buffer.byteLength(key + value, "utf8") + 4, 0)
  );
}

interface PhaseState {
  base: "load" | "interactive";
  action?: { cmd: string; seq: number; until: number };
  seq: number;
}

export interface ActionHandle {
  tab: number;
  seq: number;
}

/** phase 过滤校验（load/interactive/action:<cmd>/action:*）。 */
export function parsePhaseFilter(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  if (value === "load" || value === "interactive" || value === "action:*") return value;
  if (value.startsWith("action:") && value.length > "action:".length) return value;
  throw new Error(`invalid phase: ${value} (load|interactive|action:<cmd>)`);
}

function phaseMatches(filter: string, phase: string): boolean {
  if (!filter) return true;
  if (filter === "action:*") return phase.startsWith("action:");
  return filter === phase;
}

function positiveInt(raw: unknown, fallback: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function normalizeConsoleType(raw: unknown): string {
  const type = String(raw ?? "all").toLowerCase();
  if (!type || type === "all") return "all";
  if (type === "warning") return "warn";
  if (["error", "warn", "log", "info", "debug", "exceptions"].includes(type)) return type;
  throw new Error(`unknown type: ${type} (all/error/warning/log/info/debug/exceptions)`);
}

function normalizeNetworkTypeFilter(raw: unknown): string {
  const type = String(raw ?? "all").toLowerCase();
  if (!type || type === "all") return "all";
  if (type === "document") return "doc";
  if (["xhr", "fetch", "doc", "script", "image", "font", "other"].includes(type)) return type;
  throw new Error(`unknown type: ${type} (all/xhr/fetch/doc/script/image/font/other)`);
}

function normalizeGroup(raw: unknown, keyAllowed: boolean): string {
  const group = String(raw ?? "burst");
  if (!group || group === "burst") return "burst";
  if (group === "none" || (keyAllowed && group === "key")) return group;
  throw new Error(`unknown group: ${group} (${keyAllowed ? "burst/key/none" : "burst/none"})`);
}

/** status 过滤校验：空/all、2xx-5xx、纯数字。 */
export function validateStatusFilter(raw: unknown): string {
  const value = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!value || value.toLowerCase() === "all") return "";
  const lower = value.toLowerCase();
  const cls = lower.endsWith("xx") ? lower.slice(0, -2) : "";
  if (cls) {
    if (["2", "3", "4", "5"].includes(cls)) return lower;
    throw new Error(`invalid status: ${value} (2xx|3xx|4xx|5xx|<code>)`);
  }
  if (/^\d+$/.test(value) && Number(value) <= 2_147_483_647) return value;
  throw new Error(`invalid status: ${value} (2xx|3xx|4xx|5xx|<code>)`);
}

function statusMatches(filter: string, status: number): boolean {
  if (!filter) return true;
  const lower = filter.toLowerCase();
  if (lower.endsWith("xx")) {
    return status / 100 === Number(lower.slice(0, -2));
  }
  return String(status) === lower;
}

function isSecretHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "authorization" || lower === "cookie" || lower === "set-cookie";
}

/** headers → 对象；默认对 Authorization/Cookie/Set-Cookie 脱敏。 */
export function headersToJson(headers: Array<[string, string]>, reveal: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of headers) out[key] = !reveal && isSecretHeader(key) ? "<redacted>" : value;
  return out;
}

export interface LogStore {
  readConsole(args: Record<string, unknown>): Json;
  readNetwork(args: Record<string, unknown>): Json;
  beginAction(tab: number, command: string): ActionHandle;
  endAction(handle: ActionHandle): void;
  releaseTab(tab: number): void;
  clearAll(): void;
  consoleSize(): number;
  networkSize(): number;
  findNetwork(pattern: string, since?: number): { url: string; status: number; timestamp: number } | null;
  markExpect(pattern: string): number;
  expectCursor(): number | undefined;
  expectPattern(): string | undefined;
  clearExpect(): void;
}

/**
 * 每 tab 独立的 console/network 环形缓冲：只订阅 Driver 事件，负责字节预算、
 * phase 归因、过滤/聚合与出口脱敏。关闭 tab 释放该 tab，关闭会话释放全部。
 */
export function createLogStore(
  driver: Driver,
  options: { config?: LogsConfig; clock?: () => number } = {},
): LogStore {
  const config = options.config ?? defaultLogsConfig();
  const clock = options.clock ?? (() => Date.now());
  const consoleBuffers = new Map<number, BufferState<ConsoleStored>>();
  const networkBuffers = new Map<number, BufferState<NetworkStored>>();
  const consolePool: BufferPool = { bytes: 0, budget: config.consoleBytes, order: 0 };
  const networkPool: BufferPool = { bytes: 0, budget: config.networkBytes, order: 0 };
  const phases = new Map<number, PhaseState>();
  let expect: { pattern: string; since: number } | undefined;

  const consoleBuffer = (tab: number): BufferState<ConsoleStored> => {
    let state = consoleBuffers.get(tab);
    if (!state) {
      state = createBuffer<ConsoleStored>();
      consoleBuffers.set(tab, state);
    }
    return state;
  };
  const networkBuffer = (tab: number): BufferState<NetworkStored> => {
    let state = networkBuffers.get(tab);
    if (!state) {
      state = createBuffer<NetworkStored>();
      networkBuffers.set(tab, state);
    }
    return state;
  };

  const phaseState = (tab: number): PhaseState => {
    let state = phases.get(tab);
    if (!state) {
      state = { base: "load", seq: 0 };
      phases.set(tab, state);
    }
    return state;
  };

  const currentPhase = (tab: number): string => {
    const state = phaseState(tab);
    if (state.base === "load") return "load";
    if (state.action && clock() < state.action.until) return `action:${state.action.cmd}`;
    return state.base;
  };

  driver.events.subscribe((event: DriverEvent) => {
    if (event.type === "navigation") {
      phaseState(event.tab ?? 0).base = "load";
      return;
    }
    if (event.type === "load") {
      phaseState(event.tab ?? 0).base = "interactive";
      return;
    }
    if (event.type === "network") {
      const record = event as NetworkEventData;
      const tab = record.tab ?? 0;
      const url = truncateBytes(record.url, NETWORK_URL_MAX);
      const headers = capHeaders(record.headers ?? []);
      pushBounded(networkPool, networkBuffers, networkBuffer(tab), {
        method: record.method,
        url,
        status: record.status,
        resourceType: record.resourceType,
        initiator: record.initiator,
        durationMs: record.durationMs,
        failure: record.failure,
        timestamp: record.timestamp,
        phase: currentPhase(tab),
        tab,
        headers,
        order: 0,
      }, networkSize);
      return;
    }
    const consoleEvent = event as ConsoleEvent;
    const tab = consoleEvent.tab ?? 0;
    const kind = consoleEvent.type;
    pushBounded(consolePool, consoleBuffers, consoleBuffer(tab), {
      kind,
      level: consoleEvent.level,
      text: truncateBytes(consoleEvent.text, CONSOLE_MSG_MAX),
      timestamp: consoleEvent.timestamp,
      phase: currentPhase(tab),
      source: consoleEvent.source ?? "cdp",
      tab,
      internal: consoleEvent.internal === true,
      stack: consoleEvent.type === "exception" ? truncateBytes(consoleEvent.text, CONSOLE_MSG_MAX * 2) : undefined,
      order: 0,
    }, consoleSize);
  });

  driver.tabs.onClosed((tab) => {
    dropBuffer(consolePool, consoleBuffers, tab);
    dropBuffer(networkPool, networkBuffers, tab);
    phases.delete(tab);
  });

  function resolveTabs(raw: unknown): number[] | "all" {
    if (raw === undefined || raw === null) return "all";
    const index = Number(raw);
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(`tab must be a non-negative integer (0-based), got: ${raw}`);
    }
    const tabs: TabInfo[] = driver.tabs.list();
    const info = tabs[index];
    if (!info) throw new Error(`tab index out of range: ${index} (0-based; ${tabs.length} tabs open)`);
    return [info.id];
  }

  function selectedBuffers<T>(map: Map<number, BufferState<T>>, tabs: number[] | "all"): Array<BufferState<T>> {
    if (tabs === "all") return [...map.values()];
    return tabs.map((tab) => map.get(tab)).filter((value): value is BufferState<T> => !!value);
  }

  function readConsole(args: Record<string, unknown>): Json {
    const type = normalizeConsoleType(args.type);
    const group = normalizeGroup(args.group, false);
    const phase = parsePhaseFilter(args.phase);
    const search = typeof args.search === "string" ? args.search.toLowerCase() : "";
    const includeInternal = args.includeInternal === true || args["include-internal"] === true;
    const limit = Math.min(positiveInt(args.limit, DEFAULT_LIMIT), MAX_LIMIT);
    const clear = args.clear === true;
    const tabs = resolveTabs(args.tab);

    const raw: ConsoleStored[] = [];
    for (const buffer of selectedBuffers(consoleBuffers, tabs)) raw.push(...buffer.entries);
    raw.sort((left, right) => left.timestamp - right.timestamp);
    const filtered = raw.filter((item) => {
      if (!phaseMatches(phase, item.phase)) return false;
      if (item.internal && !includeInternal) return false;
      const typeOk =
        type === "all" ||
        (type === "exceptions" ? item.kind === "exception" : item.level === type);
      if (!typeOk) return false;
      return !search || item.text.toLowerCase().includes(search);
    });

    const items: Array<Record<string, unknown>> = [];
    if (group === "burst") {
      for (const item of filtered) {
        const last = items[items.length - 1];
        if (
          last &&
          last.level === item.level &&
          last.msg === item.text &&
          last.phase === item.phase &&
          last.source === item.source &&
          last.tab === item.tab &&
          last.isException === (item.kind === "exception")
        ) {
          last.count = (last.count as number) + 1;
          last.lastTs = item.timestamp;
          if (!last.stack && item.stack) last.stack = item.stack;
          continue;
        }
        items.push(toConsoleItem(item));
      }
    } else {
      for (const item of filtered) items.push(toConsoleItem(item));
    }

    const total = items.length;
    const selected = items.slice(Math.max(0, total - limit));
    let dropped = 0;
    let bytes = 0;
    for (const buffer of selectedBuffers(consoleBuffers, tabs)) {
      dropped += buffer.dropped;
      bytes += buffer.bytes;
    }
    if (clear) {
      for (const buffer of selectedBuffers(consoleBuffers, tabs)) {
        consolePool.bytes = Math.max(0, consolePool.bytes - buffer.bytes);
        buffer.entries.length = 0;
        buffer.bytes = 0;
      }
    }
    return {
      items: selected,
      logs: selected.map((item) => `[${item.level}] ${item.msg}`),
      dropped,
      bytes,
      total,
      limit,
      type,
      search,
      group,
      phase,
      clear,
    } as unknown as Json;
  }

  function toConsoleItem(item: ConsoleStored): Record<string, unknown> {
    const output: Record<string, unknown> = {
      level: item.level,
      // msg 是 1.12+ 契约字段；text 是 P1 兼容字段。
      msg: item.text,
      text: item.text,
      count: 1,
      firstTs: item.timestamp,
      lastTs: item.timestamp,
      phase: item.phase,
      source: item.source,
      tab: item.tab,
      isException: item.kind === "exception",
    };
    if (item.stack) output.stack = item.stack;
    return output;
  }

  function readNetwork(args: Record<string, unknown>): Json {
    const type = normalizeNetworkTypeFilter(args.type);
    const status = validateStatusFilter(args.status);
    const failed = args.failed === undefined ? undefined : args.failed === true;
    const search = typeof args.search === "string" ? args.search : "";
    const group = normalizeGroup(args.group, true);
    const phase = parsePhaseFilter(args.phase);
    const includeHeaders = args.includeHeaders === true || args["include-headers"] === true;
    const revealSecrets = args.revealSecrets === true || args["reveal-secrets"] === true;
    if (revealSecrets && !includeHeaders) throw new Error("revealSecrets requires includeHeaders");
    const limit = Math.min(positiveInt(args.limit, DEFAULT_LIMIT), MAX_LIMIT);
    const clear = args.clear === true;
    const tabs = resolveTabs(args.tab);

    const raw: NetworkStored[] = [];
    for (const buffer of selectedBuffers(networkBuffers, tabs)) raw.push(...buffer.entries);
    raw.sort((left, right) => left.timestamp - right.timestamp);
    const filtered = raw.filter((item) => {
      if (!phaseMatches(phase, item.phase)) return false;
      if (type !== "all" && item.resourceType !== type) return false;
      if (!statusMatches(status, item.status)) return false;
      if (failed !== undefined) {
        const isFailed = !!item.failure || item.status === 0;
        if (isFailed !== failed) return false;
      }
      return !search || item.url.includes(search);
    });

    const items: Array<Record<string, unknown>> = [];
    const keys: string[] = [];
    for (const item of filtered) {
      const key = group === "none" ? "" : networkGroupKey(item, group);
      const last = items[items.length - 1];
      if (key && last && keys[keys.length - 1] === key) {
        const withinWindow = group === "key" || item.timestamp - (last.lastTs as number) <= config.burstWindowMs;
        if (withinWindow) {
          last.count = (last.count as number) + 1;
          last.lastTs = item.timestamp;
          last.durationMs = item.durationMs;
          if (last.failure === undefined && item.failure) last.failure = item.failure;
          if (Array.isArray(last._headers) && (last._headers as unknown[]).length === 0) last._headers = item.headers;
          continue;
        }
      }
      items.push(toNetworkItem(item));
      keys.push(key);
    }

    const total = items.length;
    const selected = items.slice(Math.max(0, total - limit)).map((item) => {
      const output = { ...item };
      const headers = (output._headers as Array<[string, string]>) ?? [];
      delete output._headers;
      if (includeHeaders) output.headers = headersToJson(headers, revealSecrets);
      return output;
    });
    let dropped = 0;
    let bytes = 0;
    for (const buffer of selectedBuffers(networkBuffers, tabs)) {
      dropped += buffer.dropped;
      bytes += buffer.bytes;
    }
    if (clear) {
      for (const buffer of selectedBuffers(networkBuffers, tabs)) {
        networkPool.bytes = Math.max(0, networkPool.bytes - buffer.bytes);
        buffer.entries.length = 0;
        buffer.bytes = 0;
      }
    }
    return { items: selected, dropped, bytes, total, limit, group, phase } as unknown as Json;
  }

  function toNetworkItem(item: NetworkStored): Record<string, unknown> {
    const output: Record<string, unknown> = {
      method: item.method,
      url: item.url,
      status: item.status,
      type: item.resourceType,
      initiator: item.initiator,
      durationMs: item.durationMs,
      phase: item.phase,
      count: 1,
      firstTs: item.timestamp,
      lastTs: item.timestamp,
      tab: item.tab,
      _headers: item.headers,
    };
    if (item.failure) output.failure = item.failure;
    return output;
  }

  function networkGroupKey(item: NetworkStored, group: string): string {
    const base = `${item.tab}|${item.method}|${item.url}|${item.status}|${item.initiator}`;
    return group === "key" ? base : `${base}|${item.phase}`;
  }

  function findNetwork(pattern: string, since?: number): { url: string; status: number; timestamp: number } | null {
    let best: { url: string; status: number; timestamp: number } | null = null;
    for (const buffer of networkBuffers.values()) {
      for (let index = buffer.entries.length - 1; index >= 0; index -= 1) {
        const item = buffer.entries[index];
        if (!item.url.includes(pattern)) continue;
        if (since !== undefined && item.timestamp < since) continue;
        if (!best || item.timestamp > best.timestamp) {
          best = { url: item.url, status: item.status, timestamp: item.timestamp };
        }
        break;
      }
    }
    return best;
  }

  return {
    readConsole,
    readNetwork,
    beginAction(tab: number, command: string): ActionHandle {
      const state = phaseState(tab);
      state.seq += 1;
      state.action = { cmd: command, seq: state.seq, until: clock() + ACTION_MAX_MS };
      return { tab, seq: state.seq };
    },
    endAction(handle: ActionHandle): void {
      const state = phases.get(handle.tab);
      if (state?.action && state.action.seq === handle.seq) {
        state.action.until = clock() + ACTION_GRACE_MS;
      }
    },
    releaseTab(tab: number): void {
      dropBuffer(consolePool, consoleBuffers, tab);
      dropBuffer(networkPool, networkBuffers, tab);
      phases.delete(tab);
    },
    clearAll(): void {
      consoleBuffers.clear();
      networkBuffers.clear();
      consolePool.bytes = 0;
      networkPool.bytes = 0;
      phases.clear();
      expect = undefined;
    },
    consoleSize(): number {
      let total = 0;
      for (const buffer of consoleBuffers.values()) total += buffer.entries.length;
      return total;
    },
    networkSize(): number {
      let total = 0;
      for (const buffer of networkBuffers.values()) total += buffer.entries.length;
      return total;
    },
    findNetwork,
    markExpect(pattern: string): number {
      const since = clock();
      expect = { pattern, since };
      return since;
    },
    expectCursor(): number | undefined {
      return expect?.since;
    },
    expectPattern(): string | undefined {
      return expect?.pattern;
    },
    clearExpect(): void {
      expect = undefined;
    },
  };
}

/** 单条 headers 合计超过 32 KiB 时丢弃后续项。 */
function capHeaders(headers: Array<[string, string]>): Array<[string, string]> {
  let total = 0;
  const out: Array<[string, string]> = [];
  for (const [key, value] of headers) {
    const cost = Buffer.byteLength(key + value, "utf8") + 4;
    if (total + cost > NETWORK_HEADERS_MAX) continue;
    total += cost;
    out.push([key, value]);
  }
  return out;
}
