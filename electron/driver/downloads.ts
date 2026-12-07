import { basename, join } from "path";
import type { DownloadItem, Session } from "electron";
import type {
  DownloadDriver,
  DownloadEvent,
  DownloadState,
  LoggerLike,
  PendingDownload,
} from "../shared/types.js";

interface ItemHandle {
  id: string;
  item: DownloadItem;
  url: string;
  suggestedFilename: string;
  startedAt: number;
  terminal: boolean;
}

function mapState(raw: string): DownloadState {
  switch (raw) {
    case "completed":
      return "completed";
    case "cancelled":
    case "canceled":
      return "canceled";
    case "interrupted":
      return "failed";
    default:
      return "progress";
  }
}

/** 把 Electron DownloadItem 封装成 Driver 下载原语；不做历史/分组/去重策略。 */
class ElectronDownloads implements DownloadDriver {
  private dir: string;
  private readonly defaultDirValue: string;
  private nextId = 0;
  private readonly handles = new Map<string, ItemHandle>();
  private readonly handlers = new Set<(event: DownloadEvent) => void>();
  private readonly willHandlers = new Set<(pending: PendingDownload) => void>();
  private readonly sessionListener = (_event: unknown, item: DownloadItem): void => this.handleWillDownload(item);

  constructor(
    private readonly session: Session,
    defaultDir: string,
    private readonly logger: LoggerLike,
  ) {
    this.dir = defaultDir;
    this.defaultDirValue = defaultDir;
    this.session.on("will-download", this.sessionListener);
  }

  directory(): string {
    return this.dir;
  }

  defaultDirectory(): string {
    return this.defaultDirValue;
  }

  setDirectory(dir: string): void {
    this.dir = dir;
  }

  subscribe(handler: (event: DownloadEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onWillDownload(handler: (pending: PendingDownload) => void): () => void {
    this.willHandlers.add(handler);
    return () => this.willHandlers.delete(handler);
  }

  cancel(id: string): boolean {
    const handle = this.handles.get(id);
    if (!handle || handle.terminal) return false;
    try {
      handle.item.cancel();
      return true;
    } catch (error) {
      this.logger.warn(`download cancel failed: ${id}`, error);
      return false;
    }
  }

  dispose(): void {
    this.session.removeListener("will-download", this.sessionListener);
    this.handlers.clear();
    this.willHandlers.clear();
    this.handles.clear();
  }

  private handleWillDownload(item: DownloadItem): void {
    const id = `dl-${this.nextId++}`;
    const startedAt = Date.now();
    const url = item.getURL();
    const suggestedFilename = item.getFilename() || "download";
    let savePath = join(this.dir, sanitizeFileName(suggestedFilename));
    const pending: PendingDownload = {
      id,
      url,
      suggestedFilename,
      totalBytes: Math.max(0, item.getTotalBytes()),
      setSavePath: (value: string) => {
        savePath = value;
      },
      cancel: () => {
        try {
          item.cancel();
        } catch {
          // 取消失败由 done 事件如实反映。
        }
      },
    };
    for (const handler of this.willHandlers) {
      try {
        handler(pending);
      } catch (error) {
        this.logger.warn(`download path resolution failed: ${id}`, error);
      }
    }
    try {
      item.setSavePath(savePath);
    } catch (error) {
      this.logger.warn(`download setSavePath failed: ${id}`, error);
    }
    const handle: ItemHandle = { id, item, url, suggestedFilename, startedAt, terminal: false };
    this.handles.set(id, handle);
    this.emit({
      phase: "start",
      id,
      url,
      filename: basename(savePath),
      path: savePath,
      totalBytes: Math.max(0, item.getTotalBytes()),
      receivedBytes: Math.max(0, item.getReceivedBytes()),
      state: "progress",
      startedAt,
    });
    item.on("updated", (_event, state) => {
      if (handle.terminal) return;
      this.emit({
        phase: "update",
        id,
        url,
        filename: basename(savePath),
        path: savePath,
        totalBytes: Math.max(0, item.getTotalBytes()),
        receivedBytes: Math.max(0, item.getReceivedBytes()),
        state: mapState(state),
        startedAt,
      });
    });
    item.once("done", (_event, state) => {
      handle.terminal = true;
      const mapped = mapState(state);
      this.emit({
        phase: "done",
        id,
        url,
        filename: basename(savePath),
        path: savePath,
        totalBytes: Math.max(item.getTotalBytes(), item.getReceivedBytes()),
        receivedBytes: Math.max(0, item.getReceivedBytes()),
        state: mapped,
        error: mapped === "failed" ? `interrupted: ${state}` : undefined,
        startedAt,
      });
      this.handles.delete(id);
    });
  }

  private emit(event: DownloadEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch (error) {
        this.logger.warn("download event handler failed", error);
      }
    }
  }
}

/** 文件名安全化：去掉路径分隔符/Windows 非法字符；空名回退 download。 */
export function sanitizeFileName(raw: string): string {
  const name = String(raw ?? "")
    .split(/[\\/]/)
    .pop() ?? "";
  const safe = name
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  return safe || "download";
}

/** 创建下载原语；download 目录由 Ops 决定并可通过 setDirectory 切换。 */
export function createElectronDownloads(
  session: Session,
  defaultDir: string,
  logger: LoggerLike,
): DownloadDriver & { dispose(): void } {
  return new ElectronDownloads(session, defaultDir, logger);
}
