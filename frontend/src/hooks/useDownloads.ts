// 面板下载列表：可见时 1s 轮询 + downloads-changed 事件节流刷新 + 取消/删除/打开目录。
import { useCallback, useEffect, useRef, useState } from "react";
import { btListen } from "../api/bt.ts";
import { postApi } from "../api/http.ts";
import { decideDownloadsChanged } from "../lib/download-events.ts";
import { useToast } from "./useToast.ts";
import type { PanelTab, PanelView } from "./usePanel.ts";

/** 下载条目（与 /api/downloads 的 camelCase 字段一致） */
export interface DownloadItemView {
  id: string;
  url: string;
  filename: string;
  path: string;
  totalBytes: number;
  receivedBytes: number;
  state: "progress" | "completed" | "failed" | "canceled";
  error?: string;
  startedAt: number;
}

/** 按目录分组的下载列表 */
export interface DownloadGroupView {
  dir: string;
  items: DownloadItemView[];
}

/** /api/downloads 快照 */
export interface DownloadsSnapshot {
  dir: string;
  groups: DownloadGroupView[];
}

/** 下载事件触发刷新的最小间隔（ms）：同一批事件合并成一次请求 */
const DOWNLOAD_EVENT_REFRESH_MS = 300;
/** 面板可见且处于下载视图时的轮询间隔（ms） */
const POLL_INTERVAL_MS = 1000;

export interface UseDownloadsOptions {
  panelOpen: boolean;
  activeTab: PanelTab;
  activeView: PanelView;
  /** 切换视图 / 面板重开时递增，触发立即刷新 */
  refreshToken: number;
}

export interface DownloadsApi {
  snapshot: DownloadsSnapshot | null;
  total: number;
  expandedDirs: ReadonlySet<string>;
  toggleGroup: (dir: string) => void;
  busyIds: ReadonlySet<string>;
  cancelDownload: (id: string) => void;
  deleteDownload: (id: string) => void;
}

/** 归一化下载快照（缺失/非法结构容错）。 */
function normalizeSnapshot(raw: unknown): DownloadsSnapshot {
  const data = (raw ?? {}) as { dir?: unknown; groups?: unknown };
  const groups = Array.isArray(data.groups) ? (data.groups as DownloadGroupView[]) : [];
  return { dir: typeof data.dir === "string" ? data.dir : "", groups };
}

/** 面板下载列表状态机。 */
export function useDownloads(options: UseDownloadsOptions): DownloadsApi {
  const { panelOpen, activeTab, activeView, refreshToken } = options;
  const { notify } = useToast();
  const [snapshot, setSnapshot] = useState<DownloadsSnapshot | null>(null);
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());

  const stateRef = useRef({ panelOpen, activeTab, activeView });
  stateRef.current = { panelOpen, activeTab, activeView };
  const signatureRef = useRef("");
  const inFlightRef = useRef(false);
  const lastEventRefreshAtRef = useRef(0);
  const eventTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 拉取下载列表（仅面板开 + AI 页 + 下载视图 + 页面可见时真正请求）。 */
  const pollDownloads = useCallback(async () => {
    const current = stateRef.current;
    if (
      !current.panelOpen ||
      current.activeTab !== "ai" ||
      current.activeView !== "downloads" ||
      document.visibilityState === "hidden" ||
      inFlightRef.current
    ) {
      return;
    }
    inFlightRef.current = true;
    try {
      const resp = await postApi("/api/downloads", {}, "panel");
      if (resp?.success && resp.data) {
        const next = normalizeSnapshot(resp.data);
        const signature = JSON.stringify({ dir: next.dir, groups: next.groups });
        if (signature !== signatureRef.current) {
          signatureRef.current = signature;
          setSnapshot(next);
          setBusyIds(new Set());
        }
      }
    } catch (e) {
      console.error("[panel] poll downloads failed:", e);
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  /** 事件驱动的下载列表刷新（节流 ≥300ms，窗口末尾补一次）。 */
  const scheduleDownloadsRefresh = useCallback(() => {
    const wait = DOWNLOAD_EVENT_REFRESH_MS - (Date.now() - lastEventRefreshAtRef.current);
    if (wait <= 0) {
      lastEventRefreshAtRef.current = Date.now();
      signatureRef.current = "";
      void pollDownloads();
      return;
    }
    if (eventTimerRef.current) return;
    eventTimerRef.current = setTimeout(() => {
      eventTimerRef.current = null;
      lastEventRefreshAtRef.current = Date.now();
      signatureRef.current = "";
      void pollDownloads();
    }, wait);
  }, [pollDownloads]);

  // 视图切换 / 面板重开：清签名并立即刷新一次
  useEffect(() => {
    signatureRef.current = "";
    void pollDownloads();
  }, [refreshToken, pollDownloads]);

  // 1s 保底轮询（poll 自身按可见性判断是否发请求）
  useEffect(() => {
    const timer = setInterval(() => void pollDownloads(), POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [pollDownloads]);

  // 面板重新可见时立即刷新一次
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible" && stateRef.current.panelOpen) void pollDownloads();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [pollDownloads]);

  // downloads-changed：仅当前在下载视图时刷新（不切视图/不展开/不滚动）
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | null = null;
    void (async () => {
      try {
        off = await btListen("downloads-changed", (event) => {
          const decision = decideDownloadsChanged(event.payload, stateRef.current.activeView);
          if (decision?.action === "refresh") scheduleDownloadsRefresh();
        });
      } catch (err) {
        console.warn("[panel] listen downloads-changed failed:", err);
      }
      if (disposed) off?.();
    })();
    return () => {
      disposed = true;
      off?.();
      if (eventTimerRef.current) {
        clearTimeout(eventTimerRef.current);
        eventTimerRef.current = null;
      }
    };
  }, [scheduleDownloadsRefresh]);

  const toggleGroup = useCallback((dir: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dir)) next.delete(dir);
      else next.add(dir);
      return next;
    });
  }, []);

  const markBusy = useCallback((id: string) => {
    setBusyIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  /** 取消进行中的下载（失败用统一 toast 提示）。 */
  const cancelDownload = useCallback(
    (id: string) => {
      markBusy(id);
      void (async () => {
        try {
          const resp = await postApi("/api/downloads", { cancel: id }, "panel");
          if (resp?.success === false) notify(`取消失败:${resp.error || "未知错误"}`, "err");
          else notify("已取消下载", "ok");
        } catch (e) {
          console.error("[panel] cancel download failed:", e);
          notify("取消失败", "err");
        }
        signatureRef.current = "";
        void pollDownloads();
      })();
    },
    [markBusy, notify, pollDownloads],
  );

  /** 删除一条已结束的下载（记录 + 磁盘文件；失败用统一 toast 提示）。 */
  const deleteDownload = useCallback(
    (id: string) => {
      markBusy(id);
      void (async () => {
        try {
          const resp = await postApi("/api/downloads", { delete: id }, "panel");
          if (resp?.success === false) {
            notify(`删除失败:${resp.error || "未知错误"}`, "err");
          } else if (resp?.data && resp.data.deleted === false) {
            notify(`已删除记录，文件未删除:${resp.data.error || "未知原因"}`, "bad");
          } else {
            notify("已删除记录与文件", "ok");
          }
        } catch (e) {
          console.error("[panel] delete download failed:", e);
          notify("删除失败", "err");
        }
        signatureRef.current = "";
        void pollDownloads();
      })();
    },
    [markBusy, notify, pollDownloads],
  );

  const total = (snapshot?.groups ?? []).reduce(
    (count, group) => count + (Array.isArray(group.items) ? group.items.length : 0),
    0,
  );

  return {
    snapshot,
    total,
    expandedDirs,
    toggleGroup,
    busyIds,
    cancelDownload,
    deleteDownload,
  };
}
