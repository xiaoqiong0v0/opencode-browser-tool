import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { basename, dirname, isAbsolute, join, parse as parsePath } from "path";
import type { DownloadDriver, DownloadEvent, DownloadState, Json, LoggerLike } from "../shared/types.js";

/** 每组默认保留条数（BT_DOWNLOAD_HISTORY）。 */
const DEFAULT_HISTORY_LIMIT = 64;
/** 目录持久化文件名（会话数据目录根下）。 */
export const DIR_FILE_NAME = "download-dir.txt";
/** 历史持久化文件名（与 1.x 同名同格式）。 */
export const HISTORY_FILE_NAME = "download-history.json";
/** 重启后仍为 progress 的记录写入的错误文案。 */
export const INTERRUPTED_ERROR = "interrupted by restart";

interface DownloadRecordItem {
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

interface StoredRecord {
  item: DownloadRecordItem;
  dir: string;
  lastActivity: number;
}

export interface DownloadStore {
  command(args: Record<string, unknown>): Json;
  dirCommand(args: Record<string, unknown>): Json;
  /** 下载记录涉及的全部目录（当前目录 + 历史分组目录）。 */
  roots(): string[];
  flush(): void;
  closeSession(): void;
}

export interface DownloadStoreOptions {
  /** 命令行 `--download-dir`：优先级高于会话持久化目录。 */
  commandLineDir?: string;
}

function historyLimit(): number {
  const raw = process.env.BT_DOWNLOAD_HISTORY;
  const value = raw ? Number(raw) : NaN;
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_HISTORY_LIMIT;
}

function sanitizeFileName(raw: string): string {
  const name = String(raw ?? "").split(/[\\/]/).pop() ?? "";
  const safe = name
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim()
    .slice(0, 120);
  return safe || "download";
}

/** 词法归一化（不访问文件系统）；保留绝对路径语义。 */
function normalizeDir(raw: string): string {
  const resolved = join(raw); // join 会消掉 `.`/`..` 与尾部分隔符
  return resolved || raw;
}

function isRoot(path: string): boolean {
  const info = parsePath(path);
  return path === info.root;
}

/** 受保护系统目录：Windows 系统目录 / Linux 常见系统根。 */
function isProtectedDir(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").toLowerCase();
  const roots = ["/etc", "/usr", "/bin", "/sbin", "/boot", "/dev", "/proc", "/sys", "/run", "/var", "/lib"];
  if (roots.some((root) => normalized === root || normalized.startsWith(`${root}/`))) return true;
  for (const key of ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    const base = process.env[key];
    if (!base) continue;
    const prefix = base.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function prepareDirectory(raw: string): string {
  const path = normalizeDir(raw.trim());
  if (!path || !isAbsolute(path)) throw new Error("download directory must be an absolute path");
  if (isRoot(path)) throw new Error("refusing to use a filesystem root as download directory");
  if (isProtectedDir(path)) throw new Error("refusing to use a protected system directory");
  mkdirSync(path, { recursive: true });
  return path;
}

function uniqueFileName(dir: string, suggested: string, taken: Set<string>): string {
  const safe = sanitizeFileName(suggested);
  const exists = (name: string): boolean => taken.has(join(dir, name)) || existsSync(join(dir, name));
  if (!exists(safe)) return safe;
  const info = parsePath(safe);
  const stem = info.ext ? safe.slice(0, -(info.ext.length + 1)) : safe;
  for (let index = 1; index <= 1000; index += 1) {
    const candidate = info.ext ? `${stem} (${index}).${info.ext}` : `${stem} (${index})`;
    if (!exists(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${info.ext ? `.${info.ext}` : ""}`;
}

function isTerminal(state: DownloadState): boolean {
  return state !== "progress";
}

function parseLimit(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error("limit must be a positive integer");
  return value;
}

/**
 * 下载历史/目录策略（Ops）：终态 sticky、去重、分组、持久化；Driver 只负责 DownloadItem。
 *
 * 目录解析顺序：`<dataDir>/download-dir.txt` → Driver 默认目录；写入原子替换。
 * 历史文件 `<dataDir>/download-history.json` 与 1.x 同名同格式（item 数组）。
 */
export function createDownloadStore(
  driver: DownloadDriver,
  dataDir: string | undefined,
  logger: LoggerLike,
  options: DownloadStoreOptions = {},
): DownloadStore {
  const limit = historyLimit();
  const records: StoredRecord[] = [];
  const historyPath = dataDir ? join(dataDir, HISTORY_FILE_NAME) : undefined;
  const dirFilePath = dataDir ? join(dataDir, DIR_FILE_NAME) : undefined;
  let dirty = false;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  const defaultDir = normalizeDir(driver.defaultDirectory());

  const markDirty = (): void => {
    dirty = true;
    if (closed) return;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, 250);
    timer.unref?.();
  };

  function writeHistory(): void {
    if (!historyPath) return;
    const payload = records.map((record) => record.item);
    const temporary = `${historyPath}.tmp-${process.pid}`;
    try {
      mkdirSync(dirname(historyPath), { recursive: true });
      writeFileSync(temporary, JSON.stringify(payload), "utf8");
      renameSync(temporary, historyPath);
      dirty = false;
    } catch (error) {
      logger.warn("write download history failed", error);
      try {
        rmSync(temporary, { force: true });
      } catch {
        // 清理失败不影响主流程。
      }
    }
  }

  function flush(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (dirty) writeHistory();
  }

  function restore(): void {
    if (!historyPath) return;
    let text: string;
    try {
      text = readFileSync(historyPath, "utf8");
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      logger.warn("download history is not valid JSON; starting empty", error);
      return;
    }
    if (!Array.isArray(parsed)) {
      logger.warn("download history is not an array; starting empty");
      return;
    }
    let interrupted = 0;
    for (const value of parsed) {
      if (!value || typeof value !== "object") continue;
      const raw = value as Record<string, unknown>;
      const id = typeof raw.id === "string" ? raw.id : "";
      const path = typeof raw.path === "string" ? raw.path : "";
      if (!id || !path) continue;
      let state = (typeof raw.state === "string" ? raw.state : "failed") as DownloadState;
      let error = typeof raw.error === "string" ? raw.error : undefined;
      if (state === "progress") {
        state = "failed";
        error = INTERRUPTED_ERROR;
        interrupted += 1;
      }
      const item: DownloadRecordItem = {
        id,
        url: typeof raw.url === "string" ? raw.url : "",
        filename: typeof raw.filename === "string" ? raw.filename : basename(path),
        path,
        totalBytes: Number(raw.totalBytes) || 0,
        receivedBytes: Number(raw.receivedBytes) || 0,
        state,
        error,
        startedAt: Number(raw.startedAt) || 0,
      };
      records.push({ item, dir: dirname(path), lastActivity: item.startedAt });
    }
    if (interrupted > 0) markDirty();
  }

  function applyPersistedDir(): void {
    if (!dirFilePath) return;
    try {
      const raw = readFileSync(dirFilePath, "utf8").trim();
      if (!raw) return;
      const dir = prepareDirectory(raw);
      driver.setDirectory(dir);
    } catch (error) {
      logger.warn("ignore persisted download directory", error);
    }
  }

  function pruneDir(dir: string): void {
    const finished = records
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => record.dir === dir && isTerminal(record.item.state))
      .sort((left, right) => left.record.item.startedAt - right.record.item.startedAt);
    if (finished.length <= limit) return;
    const remove = new Set(finished.slice(0, finished.length - limit).map(({ record }) => record));
    for (let index = records.length - 1; index >= 0; index -= 1) {
      if (remove.has(records[index])) records.splice(index, 1);
    }
  }

  driver.onWillDownload((pending) => {
    const dir = driver.directory();
    const taken = new Set(
      records.filter((record) => record.item.state === "progress").map((record) => record.item.path),
    );
    const name = uniqueFileName(dir, pending.suggestedFilename, taken);
    pending.setSavePath(join(dir, name));
  });

  driver.subscribe((event: DownloadEvent) => {
    if (event.phase === "start") {
      if (records.some((record) => record.item.id === event.id)) return;
      records.push({
        item: {
          id: event.id,
          url: event.url,
          filename: event.filename,
          path: event.path,
          totalBytes: event.totalBytes,
          receivedBytes: event.receivedBytes,
          state: "progress",
          startedAt: event.startedAt,
        },
        dir: dirname(event.path),
        lastActivity: event.startedAt,
      });
      markDirty();
      return;
    }
    const record = records.find((entry) => entry.item.id === event.id);
    if (!record) return;
    if (record.item.state !== "progress") return; // 终态 sticky
    record.item.receivedBytes = Math.max(0, event.receivedBytes);
    if (event.totalBytes > 0) record.item.totalBytes = event.totalBytes;
    record.lastActivity = Date.now();
    if (event.phase === "done") {
      record.item.state = event.state;
      record.item.error = event.error;
      if (record.item.totalBytes === 0 && record.item.receivedBytes > 0) {
        record.item.totalBytes = record.item.receivedBytes;
      }
      pruneDir(record.dir);
    }
    markDirty();
  });

  function snapshot(limitPerGroup: number | undefined): Json {
    const groups: Array<{ dir: string; activity: number; items: StoredRecord[] }> = [];
    for (const record of records) {
      const group = groups.find((entry) => entry.dir === record.dir);
      if (group) {
        group.activity = Math.max(group.activity, record.lastActivity);
        group.items.push(record);
      } else {
        groups.push({ dir: record.dir, activity: record.lastActivity, items: [record] });
      }
    }
    for (const group of groups) {
      group.items.sort((left, right) =>
        right.item.startedAt - left.item.startedAt || right.item.id.localeCompare(left.item.id),
      );
      if (limitPerGroup) group.items = group.items.slice(0, limitPerGroup);
    }
    groups.sort((left, right) => right.activity - left.activity || left.dir.localeCompare(right.dir));
    return {
      dir: driver.directory(),
      groups: groups.map((group) => ({ dir: group.dir, items: group.items.map((record) => record.item) })),
    } as unknown as Json;
  }

  function cancel(id: string): void {
    const record = records.find((entry) => entry.item.id === id);
    if (!record) throw new Error(`download not found: ${id}`);
    if (record.item.state !== "progress") throw new Error("download is not in progress");
    record.item.state = "canceled";
    record.item.error = undefined;
    record.lastActivity = Date.now();
    driver.cancel(id);
    try {
      rmSync(record.item.path, { force: true });
    } catch {
      // 半成品删除失败不影响取消结果。
    }
    pruneDir(record.dir);
    markDirty();
  }

  function remove(id: string): Json {
    const index = records.findIndex((entry) => entry.item.id === id);
    if (index < 0) throw new Error(`download not found: ${id}`);
    if (records[index].item.state === "progress") throw new Error("download is in progress; cancel it first");
    const [record] = records.splice(index, 1);
    markDirty();
    try {
      const info = statSync(record.item.path);
      if (!info) throw new Error("missing");
      rmSync(record.item.path, { force: true });
      return { deleted: true, filename: record.item.filename };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return {
        deleted: false,
        filename: record.item.filename,
        error: code === "ENOENT" ? "file not found" : String((error as Error).message ?? error),
      };
    }
  }

  function clearFinished(): void {
    for (let index = records.length - 1; index >= 0; index -= 1) {
      if (isTerminal(records[index].item.state)) records.splice(index, 1);
    }
    markDirty();
  }

  function setDirectory(raw: string): Json {
    const dir = prepareDirectory(raw);
    driver.setDirectory(dir);
    let persisted = false;
    if (dirFilePath) {
      try {
        mkdirSync(dirname(dirFilePath), { recursive: true });
        writeFileSync(dirFilePath, dir, "utf8");
        persisted = true;
      } catch (error) {
        logger.warn("persist download directory failed", error);
      }
    }
    return { dir, defaultDir, persisted } as unknown as Json;
  }

  function resetDirectory(): Json {
    if (dirFilePath) {
      try {
        rmSync(dirFilePath, { force: true });
      } catch (error) {
        logger.warn("remove persisted download directory failed", error);
      }
    }
    try {
      mkdirSync(defaultDir, { recursive: true });
    } catch {
      // 默认目录不可创建时保留原目录。
    }
    driver.setDirectory(defaultDir);
    return { dir: defaultDir, defaultDir } as unknown as Json;
  }

  // 目录优先级：命令行 > 会话持久化 > Driver 默认（<dataDir>/downloads）。
  const commandLineDir = options.commandLineDir?.trim();
  let commandLineApplied = false;
  if (commandLineDir) {
    try {
      driver.setDirectory(prepareDirectory(commandLineDir));
      commandLineApplied = true;
    } catch (error) {
      logger.warn("ignore command line download directory", error);
    }
  }
  if (!commandLineApplied) applyPersistedDir();
  restore();

  return {
    command(args: Record<string, unknown>): Json {
      const limitPerGroup = parseLimit(args.limit);
      const deleteId = typeof args.delete === "string" ? args.delete.trim() : "";
      if (deleteId) return remove(deleteId);
      const cancelId = typeof args.cancel === "string" ? args.cancel.trim() : "";
      if (cancelId) cancel(cancelId);
      if (args.clear === true) clearFinished();
      return snapshot(limitPerGroup);
    },
    dirCommand(args: Record<string, unknown>): Json {
      if (typeof args.set === "string") return setDirectory(args.set);
      if (args.reset === true) return resetDirectory();
      return { dir: driver.directory(), defaultDir, limit } as unknown as Json;
    },
    roots(): string[] {
      const unique = new Set<string>([driver.directory()]);
      for (const record of records) unique.add(record.dir);
      return [...unique];
    },
    flush,
    closeSession(): void {
      flush();
    },
  };
}
