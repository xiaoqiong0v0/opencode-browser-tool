// 工具栏下载角标：未读状态机 + 脉冲动画 + title 更新。
// 数据来源：downloads-changed（开始/完成置未读）、downloads-view-state（下载视图打开即清未读）。
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { btListen } from "../api/bt.ts";
import { postApi } from "../api/http.ts";
import {
  applyDownloadEvent,
  clearDownloadUnread,
  createDownloadBadgeState,
  downloadEventTitle,
  downloadsBadgeText,
  isDownloadStart,
  seedUnreadFromSnapshot,
  setDownloadViewOpen,
  type DownloadBadgeState,
} from "../lib/download-badge.ts";

/** 角标脉冲动画时长（ms）：与 toolbar.css 的 `@keyframes dl-badge-pulse` 同步维护 */
const BADGE_PULSE_MS = 1000;

export interface DownloadBadgeApi {
  /** 角标文本（空串表示隐藏） */
  badgeText: string;
  /** 是否隐藏角标 */
  hidden: boolean;
  /** 下载按钮 title（有新下载时带文件名） */
  buttonTitle: string;
  /** 角标 DOM 引用（脉冲动画在其上增删 .pulse） */
  badgeRef: RefObject<HTMLSpanElement | null>;
  /** 用户点下载按钮时立即清未读 */
  clearUnread: () => void;
}

/**
 * 下载角标状态机。
 *
 * 监听失败只告警，不影响工具栏其它功能；首帧用 /api/downloads 快照补齐进行中下载的未读。
 */
export function useDownloadBadge(): DownloadBadgeApi {
  const badgeRef = useRef<HTMLSpanElement>(null);
  const stateRef = useRef<DownloadBadgeState>(createDownloadBadgeState());
  const [badge, setBadge] = useState<DownloadBadgeState>(stateRef.current);
  const [downloadTitle, setDownloadTitle] = useState<string | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const apply = useCallback((next: DownloadBadgeState) => {
    if (next === stateRef.current) return;
    stateRef.current = next;
    setBadge(next);
  }, []);

  const triggerPulse = useCallback(() => {
    const span = badgeRef.current;
    if (span) {
      span.classList.remove("pulse");
      void span.offsetWidth;
      span.classList.add("pulse");
    }
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    pulseTimer.current = setTimeout(() => {
      pulseTimer.current = null;
      badgeRef.current?.classList.remove("pulse");
    }, BADGE_PULSE_MS);
  }, []);

  useEffect(() => {
    let disposed = false;
    let offDownloads: (() => void) | null = null;
    let offViewState: (() => void) | null = null;
    void (async () => {
      try {
        offDownloads = await btListen("downloads-changed", (event) => {
          const payload = event.payload;
          if (isDownloadStart(payload)) {
            const title = downloadEventTitle(payload);
            if (title) setDownloadTitle(title);
          }
          const prev = stateRef.current;
          const next = applyDownloadEvent(prev, payload);
          if (next === prev) return;
          apply(next);
          if (next.unreadIds.length > prev.unreadIds.length) triggerPulse();
        });
      } catch (err) {
        console.warn("[toolbar] downloads-changed unavailable:", err);
      }
      try {
        offViewState = await btListen<{ open?: unknown }>("downloads-view-state", (event) => {
          apply(setDownloadViewOpen(stateRef.current, event.payload?.open === true));
        });
      } catch (err) {
        console.warn("[toolbar] downloads-view-state unavailable:", err);
      }
      if (disposed) {
        offDownloads?.();
        offViewState?.();
        return;
      }
      try {
        const resp = await postApi("/api/downloads", {}, "toolbar");
        if (resp?.success === false || disposed) return;
        apply(seedUnreadFromSnapshot(stateRef.current, resp?.data));
      } catch (e) {
        console.warn("[toolbar] seed downloads badge failed:", e);
      }
    })();
    return () => {
      disposed = true;
      offDownloads?.();
      offViewState?.();
      if (pulseTimer.current) {
        clearTimeout(pulseTimer.current);
        pulseTimer.current = null;
      }
    };
  }, [apply, triggerPulse]);

  const clearUnread = useCallback(() => {
    apply(clearDownloadUnread(stateRef.current));
  }, [apply]);

  const badgeText = downloadsBadgeText(badge.unreadIds.length);
  return {
    badgeText,
    hidden: badgeText === "",
    buttonTitle: downloadTitle ?? "下载",
    badgeRef,
    clearUnread,
  };
}
