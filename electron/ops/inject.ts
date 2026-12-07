import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import type { Driver, Json, LoggerLike } from "../shared/types.js";

/** 规则目录/文件名（与会话数据目录同源）。 */
const INJECT_DIR = "inject";
const RULES_FILE = "rules.json";
const RULES_VERSION = 1;
/** 规则数上限。 */
const MAX_RULES = 20;
/** 单条规则 items 载荷上限（code 合计）。 */
const MAX_RULE_ITEMS_BYTES = 256 * 1024;
/** 全部规则 items 载荷上限。 */
const MAX_TOTAL_ITEMS_BYTES = 1024 * 1024;
/** 连续失败达到该值自动禁用。 */
const AUTO_DISABLE_STREAK = 3;
/** 单条注入脚本执行预算。 */
const ITEM_TIMEOUT_MS = 15_000;
/** `last.error` 最大字符数。 */
const MAX_ERROR_CHARS = 300;

interface InjectItem {
  kind: "text";
  code: string;
  name: string;
}

interface LastRun {
  ts: number;
  ok: number;
  failed: number;
  error: string;
}

interface Rule {
  id: string;
  match: string;
  enabled: boolean;
  order: number;
  items: InjectItem[];
  last: LastRun;
  failStreak: number;
}

interface RulesFile {
  version: number;
  rules: Rule[];
}

interface RunOutcome {
  id: string;
  ok: number;
  failed: number;
  error: string;
}

export interface InjectStore {
  command(args: Record<string, unknown>): Promise<Json>;
  /** 等待当前在跑的注入批次全部结束（测试/关闭用）。 */
  flush(): Promise<void>;
  close(): void;
}

export interface InjectStoreOptions {
  driver: Driver;
  dataDir?: string;
  logger: LoggerLike;
  clock: () => number;
}

function defaultFile(): RulesFile {
  return { version: RULES_VERSION, rules: [] };
}

function rulesPath(dir: string): string {
  return join(dir, INJECT_DIR, RULES_FILE);
}

function payloadBytes(items: InjectItem[]): number {
  return items.reduce((sum, item) => sum + Buffer.byteLength(item.code, "utf8"), 0);
}

function totalBytes(rules: Rule[]): number {
  return rules.reduce((sum, rule) => sum + payloadBytes(rule.items), 0);
}

/** 截断到指定字符数（按码点，避免切断多字节）。 */
function truncate(text: string, max = MAX_ERROR_CHARS): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : text;
}

/** glob：仅 `*` 有特殊含义，大小写不敏感；其余按字面量。 */
export function globMatch(pattern: string, text: string): boolean {
  const p = Array.from(pattern.toLowerCase());
  const t = Array.from(text.toLowerCase());
  let pi = 0;
  let ti = 0;
  let star: { p: number; t: number } | null = null;
  while (ti < t.length) {
    if (pi < p.length && p[pi] !== "*" && p[pi] === t[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < p.length && p[pi] === "*") {
      star = { p: pi, t: ti };
      pi += 1;
    } else if (star) {
      pi = star.p + 1;
      ti = star.t + 1;
      star = { p: star.p, t: ti };
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === "*") pi += 1;
  return pi === p.length;
}

/** 规则匹配：`re:` 前缀走正则（区分大小写），否则 glob。 */
export function ruleMatches(pattern: string, url: string): "hit" | "miss" | { invalid: string } {
  if (pattern.startsWith("re:")) {
    try {
      return new RegExp(pattern.slice(3)).test(url) ? "hit" : "miss";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { invalid: truncate(`invalid regex: ${message}`) };
    }
  }
  return globMatch(pattern, url) ? "hit" : "miss";
}

function readRules(dir: string): RulesFile {
  const path = rulesPath(dir);
  if (!existsSync(path)) return defaultFile();
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RulesFile>;
    if (!parsed || !Array.isArray(parsed.rules)) return defaultFile();
    return { version: parsed.version || RULES_VERSION, rules: parsed.rules as Rule[] };
  } catch {
    // 坏 JSON 按空规则集处理，不 panic。
    return defaultFile();
  }
}

function saveRules(dir: string, file: RulesFile): void {
  const targetDir = join(dir, INJECT_DIR);
  mkdirSync(targetDir, { recursive: true });
  const target = rulesPath(dir);
  const tmp = join(targetDir, `${RULES_FILE}.tmp-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, JSON.stringify(file, null, 2), "utf8");
  try {
    renameSync(tmp, target);
  } catch (error) {
    try {
      writeFileSync(tmp, "", "utf8");
    } catch {
      // 清理失败不掩盖主错误。
    }
    throw error;
  }
}

function sortedRules(rules: Rule[]): Rule[] {
  return [...rules].sort(
    (a, b) => a.order - b.order || String(a.id ?? "").localeCompare(String(b.id ?? "")),
  );
}

function selectRules(rules: Rule[], url: string): { hits: Rule[]; invalid: Array<[string, string]> } {
  const hits: Rule[] = [];
  const invalid: Array<[string, string]> = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const id = String(rule.id ?? "");
    // 坏规则字段只跳过该规则，不能让整批注入失败。
    if (typeof rule.match !== "string") {
      invalid.push([id, truncate("invalid rule: match must be a string")]);
      continue;
    }
    if (!Array.isArray(rule.items)) {
      invalid.push([id, truncate("invalid rule: items must be an array")]);
      continue;
    }
    const outcome = ruleMatches(rule.match, url);
    if (outcome === "hit") hits.push(rule);
    else if (typeof outcome === "object") invalid.push([id, outcome.invalid]);
  }
  hits.sort((a, b) => a.order - b.order || String(a.id ?? "").localeCompare(String(b.id ?? "")));
  return { hits, invalid };
}

function asBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(text)) return true;
    if (["false", "0", "no", "off"].includes(text)) return false;
  }
  return null;
}

function asInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isInteger(parsed) ? parsed : null;
  }
  return null;
}

function parseItems(raw: unknown): InjectItem[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("items must be an array");
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`items[${index}] must be an object`);
    }
    const item = entry as Record<string, unknown>;
    const kind = typeof item.kind === "string" ? item.kind.trim().toLowerCase() : "text";
    if (kind !== "text") {
      throw new Error(`items[${index}]: unsupported kind: ${kind} (only "text" is supported)`);
    }
    if (typeof item.code !== "string") throw new Error(`items[${index}].code is required`);
    return { kind: "text", code: item.code, name: typeof item.name === "string" ? item.name : "" };
  });
}

function resolveId(body: Record<string, unknown>, rules: Rule[]): string {
  const raw = typeof body.id === "string" ? body.id.trim() : "";
  if (raw) {
    if (Array.from(raw).length > 64 || /[\u0000-\u001f]/.test(raw)) {
      throw new Error("invalid id (max 64 chars, no control characters)");
    }
    if (rules.some((rule) => rule.id === raw)) throw new Error(`rule id already exists: ${raw}`);
    return raw;
  }
  let n = rules.length + 1;
  for (;;) {
    const candidate = `r${n}`;
    if (!rules.some((rule) => rule.id === candidate)) return candidate;
    n += 1;
  }
}

function requiredId(body: Record<string, unknown>): string {
  const raw = typeof body.id === "string" ? body.id.trim() : "";
  if (!raw) throw new Error("id is required");
  return raw;
}

/** 端点动作（add/list/remove/clear/enable/disable）。 */
function rulesAction(dir: string, body: Record<string, unknown>): Json {
  const action = typeof body.action === "string" ? body.action.trim().toLowerCase() : "";
  if (!action) throw new Error("action is required (add/list/remove/clear/enable/disable)");
  const file = readRules(dir);
  switch (action) {
    case "add":
      return actionAdd(dir, file, body);
    case "list":
      return { rules: sortedRules(file.rules) } as unknown as Json;
    case "remove": {
      const id = requiredId(body);
      const index = file.rules.findIndex((rule) => rule.id === id);
      if (index < 0) throw new Error(`rule not found: ${id}`);
      file.rules.splice(index, 1);
      saveRules(dir, file);
      return { rules: sortedRules(file.rules) } as unknown as Json;
    }
    case "clear":
      file.rules = [];
      saveRules(dir, file);
      return { rules: [] } as unknown as Json;
    case "enable":
    case "disable":
      return actionSetEnabled(dir, file, body, action === "enable");
    default:
      throw new Error(`unknown action: ${action} (expected add/list/remove/clear/enable/disable)`);
  }
}

function actionAdd(dir: string, file: RulesFile, body: Record<string, unknown>): Json {
  const match = typeof body.match === "string" ? body.match.trim() : "";
  if (!match) throw new Error("match is required");
  const items = parseItems(body.items);
  const order = body.order === undefined || body.order === null ? 0 : asInt(body.order);
  if (order === null) throw new Error("order must be an integer");
  const enabled = body.enabled === undefined || body.enabled === null ? true : asBool(body.enabled);
  if (enabled === null) throw new Error("enabled must be a boolean");
  if (file.rules.length >= MAX_RULES) throw new Error(`rule limit reached (max ${MAX_RULES})`);
  const bytes = payloadBytes(items);
  if (bytes > MAX_RULE_ITEMS_BYTES) {
    throw new Error(`rule items too large: ${bytes} B exceeds 256 KiB limit`);
  }
  const total = totalBytes(file.rules) + bytes;
  if (total > MAX_TOTAL_ITEMS_BYTES) {
    throw new Error(`rules too large: ${total} B exceeds 1 MiB total limit`);
  }
  const id = resolveId(body, file.rules);
  const rule: Rule = {
    id,
    match,
    enabled,
    order,
    items,
    last: { ts: 0, ok: 0, failed: 0, error: "" },
    failStreak: 0,
  };
  file.rules.push(rule);
  saveRules(dir, file);
  return { rules: sortedRules(file.rules), rule } as unknown as Json;
}

function actionSetEnabled(
  dir: string,
  file: RulesFile,
  body: Record<string, unknown>,
  enabled: boolean,
): Json {
  const id = requiredId(body);
  const rule = file.rules.find((entry) => entry.id === id);
  if (!rule) throw new Error(`rule not found: ${id}`);
  rule.enabled = enabled;
  // 显式 enable 清零连续失败，否则自动禁用后再失败一次会立刻再次禁用。
  if (enabled) rule.failStreak = 0;
  saveRules(dir, file);
  return { rules: sortedRules(file.rules) } as unknown as Json;
}

/** `inject test`：只匹配不执行。 */
function testMatch(dir: string, url: string): Json {
  if (!url) throw new Error("url is required");
  const file = readRules(dir);
  const { hits, invalid } = selectRules(file.rules, url);
  if (invalid.length > 0) {
    let changed = false;
    for (const [id, error] of invalid) {
      const rule = file.rules.find((entry) => entry.id === id);
      if (rule) {
        rule.last.error = error;
        changed = true;
      }
    }
    if (changed) saveRules(dir, file);
  }
  return {
    matched: hits.map((rule) => rule.id),
    items: hits.reduce((sum, rule) => sum + rule.items.length, 0),
  } as unknown as Json;
}

/** 包装脚本：异常不外抛，统一返回 `{ok,error}`。 */
function wrapScript(code: string): string {
  return `(function(){try{\n${code}\n;return {ok:true};}catch(e){return {ok:false,error:String((e&&e.message)||e).slice(0,300)};}})()`;
}

function errorText(result: Json): string {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const value = (result as Record<string, unknown>).error;
    if (typeof value === "string" && value) return value;
  }
  return "script error";
}

function itemLabel(item: InjectItem): string {
  return item.name ? `${item.name}: ` : "";
}

function applyOutcome(rule: Rule, outcome: RunOutcome, ts: number): void {
  rule.last = { ts, ok: outcome.ok, failed: outcome.failed, error: outcome.error };
  if (outcome.failed > 0) {
    // 旧数据可能没有 failStreak（或缺字段）；缺省按 0 计，避免 NaN 让自动禁用失效。
    const previous = typeof rule.failStreak === "number" && Number.isFinite(rule.failStreak)
      ? rule.failStreak
      : 0;
    rule.failStreak = Math.min(previous + 1, 0xffffffff);
    if (rule.failStreak >= AUTO_DISABLE_STREAK) {
      rule.enabled = false;
      rule.last.error = truncate(
        `auto-disabled after ${rule.failStreak} consecutive failed runs: ${outcome.error}`,
      );
    }
  } else {
    rule.failStreak = 0;
  }
}

/**
 * 创建注入规则存储与执行器：规则持久化、加载触发、串行执行、失败阈值。
 *
 * 只依赖 Driver 的 `inject` 原语；不 import Electron，可被假 Driver 单测。
 */
export function createInjectStore(options: InjectStoreOptions): InjectStore {
  const { driver, logger, clock } = options;
  const running = new Set<number>();
  const inflight = new Set<Promise<void>>();
  const dir = options.dataDir ?? "";

  function requireDir(): string {
    if (!dir) throw new Error("session data directory is unavailable");
    return dir;
  }

  async function runBatch(tab: number, url: string): Promise<void> {
    const baseDir = requireDir();
    const snapshot = readRules(baseDir);
    const { hits, invalid } = selectRules(snapshot.rules, url);
    for (const [id, error] of invalid) {
      logger.warn(`inject: rule ${id || "(no id)"} skipped: ${error}`);
    }
    if (hits.length === 0 && invalid.length === 0) return;
    const outcomes: RunOutcome[] = [];
    for (const rule of hits) {
      if (rule.items.length === 0) continue;
      let ok = 0;
      let failed = 0;
      let error = "";
      for (const item of rule.items) {
        try {
          const result = await driver.pages.evaluateInTab(tab, wrapScript(item.code), {
            timeoutMs: ITEM_TIMEOUT_MS,
          });
          if (result && typeof result === "object" && !Array.isArray(result) && (result as Record<string, unknown>).ok === true) {
            ok += 1;
          } else {
            failed += 1;
            error = truncate(`${itemLabel(item)}${errorText(result)}`);
          }
        } catch (cause) {
          failed += 1;
          const message = cause instanceof Error ? cause.message : String(cause);
          error = truncate(`${itemLabel(item)}${message}`);
        }
      }
      outcomes.push({ id: rule.id, ok, failed, error });
    }
    if (outcomes.length === 0 && invalid.length === 0) return;
    // 合并写回：重读文件，避免覆盖执行期间的端点增删改。
    const file = readRules(baseDir);
    const ts = clock();
    let changed = false;
    for (const outcome of outcomes) {
      const rule = file.rules.find((entry) => entry.id === outcome.id);
      if (rule) {
        applyOutcome(rule, outcome, ts);
        changed = true;
      }
    }
    for (const [id, error] of invalid) {
      const rule = file.rules.find((entry) => entry.id === id);
      if (rule) {
        rule.last.error = error;
        changed = true;
      }
    }
    if (changed) saveRules(baseDir, file);
  }

  const unsubscribe = driver.pages.onPageLoad((event) => {
    if (!event.url || running.has(event.tab)) return;
    running.add(event.tab);
    const task = runBatch(event.tab, event.url)
      .catch((error) => logger.warn("inject batch failed", error))
      .finally(() => {
        running.delete(event.tab);
        inflight.delete(task);
      });
    inflight.add(task);
  });

  return {
    async command(args: Record<string, unknown>): Promise<Json> {
      const baseDir = requireDir();
      const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
      if (action === "test" || (typeof args.url === "string" && !action)) {
        return testMatch(baseDir, typeof args.url === "string" ? args.url : "");
      }
      return rulesAction(baseDir, args);
    },
    async flush(): Promise<void> {
      await Promise.allSettled([...inflight]);
    },
    close(): void {
      unsubscribe();
      inflight.clear();
      running.clear();
    },
  };
}
