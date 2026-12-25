// 面板记录列表：初始拉取 + records-changed 推送 + 改备注/单条删/清空二次确认/发送。
import { useCallback, useEffect, useRef, useState } from "react";
import { btInvoke, btListen } from "../api/bt.ts";
import type { AnnotationRecord } from "../lib/types.ts";
import { useToast } from "./useToast.ts";

/** 「清空」按钮二次确认的有效窗口（ms）：超时自动复位 */
const CLEAR_CONFIRM_MS = 3000;

export interface RecordsApi {
  records: AnnotationRecord[];
  /** 「清空」按钮是否处于二次确认态（文案应变「确认清空？」） */
  confirming: boolean;
  /** 清空按钮是否禁用（无记录时） */
  clearDisabled: boolean;
  handleClear: () => void;
  deleteRecord: (index: number) => void;
  sendRecords: () => void;
  resetClearConfirm: () => void;
}

/** 记录列表签名（判断 records-changed 是否真的改变了列表内容）。 */
function recordsSignature(list: AnnotationRecord[]): string {
  return list
    .map((r) => `${r.index}:${r.type}:${r.selector}:${(r.note || "").length}:${(r.image || "").length}`)
    .join("|");
}

/** 面板记录状态机。 */
export function useRecords(): RecordsApi {
  const { notify } = useToast();
  const [records, setRecords] = useState<AnnotationRecord[]>([]);
  const [confirming, setConfirming] = useState(false);
  const recordsRef = useRef<AnnotationRecord[]>([]);
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmAtRef = useRef(0);
  const disposedRef = useRef(false);

  const resetClearConfirm = useCallback(() => {
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    confirmTimer.current = null;
    confirmAtRef.current = 0;
    setConfirming(false);
  }, []);

  const armClearConfirm = useCallback(() => {
    confirmAtRef.current = Date.now();
    setConfirming(true);
    if (confirmTimer.current) clearTimeout(confirmTimer.current);
    confirmTimer.current = setTimeout(() => {
      confirmTimer.current = null;
      confirmAtRef.current = 0;
      setConfirming(false);
    }, CLEAR_CONFIRM_MS);
  }, []);

  const isClearConfirming = useCallback(() => {
    if (!confirmAtRef.current) return false;
    if (Date.now() - confirmAtRef.current >= CLEAR_CONFIRM_MS) {
      resetClearConfirm();
      return false;
    }
    return true;
  }, [resetClearConfirm]);

  const applyRecords = useCallback(
    (next: AnnotationRecord[], resetConfirm: boolean) => {
      const changed = recordsSignature(next) !== recordsSignature(recordsRef.current);
      recordsRef.current = next;
      setRecords(next);
      if (changed || next.length === 0) {
        if (resetConfirm) resetClearConfirm();
      }
    },
    [resetClearConfirm],
  );

  useEffect(() => {
    disposedRef.current = false;
    let off: (() => void) | null = null;
    void (async () => {
      try {
        off = await btListen<AnnotationRecord[]>("records-changed", (event) => {
          const next = Array.isArray(event.payload) ? event.payload : [];
          applyRecords(next, true);
        });
      } catch {
        // 事件通道不可用时忽略
      }
      if (disposedRef.current) {
        off?.();
        return;
      }
      try {
        const initial = await btInvoke<AnnotationRecord[]>("panel_records");
        if (!disposedRef.current && Array.isArray(initial)) applyRecords(initial, false);
      } catch (e) {
        console.error("[panel] init failed:", e);
      }
    })();
    return () => {
      disposedRef.current = true;
      off?.();
      if (confirmTimer.current) {
        clearTimeout(confirmTimer.current);
        confirmTimer.current = null;
      }
    };
  }, [applyRecords]);

  const handleClear = useCallback(() => {
    if (!isClearConfirming()) {
      armClearConfirm();
      return;
    }
    resetClearConfirm();
    void btInvoke<number>("panel_clear_records").then(
      (removed) => notify(removed > 0 ? `已清空 ${removed} 条记录` : "无记录可清空", removed > 0 ? "ok" : "bad"),
      (e) => notify(String(e), "err"),
    );
  }, [armClearConfirm, isClearConfirming, notify, resetClearConfirm]);

  const deleteRecord = useCallback(
    (index: number) => {
      void btInvoke<boolean>("panel_delete_record", { index }).catch((e) => {
        notify(String(e), "err");
      });
    },
    [notify],
  );

  const sendRecords = useCallback(() => {
    const current = recordsRef.current;
    const imgs = current.filter((r) => r.type === "screenshot" && r.image);
    console.log(
      `[send] panel send-all: records=${current.length} ids=[${current.map((r) => r.index).join(",")}] images=${imgs.length} imageBytes=[${imgs.map((r) => (r.image || "").length).join(",")}]`,
    );
    void btInvoke<boolean>("panel_cmd", { cmd: "send-all" }).then((sent) => {
      console.log(`[send] panel send-all result: sent=${sent}`);
      if (sent) notify("已发送所有记录", "ok");
      else notify("无记录可发送", "bad");
    });
  }, [notify]);

  return {
    records,
    confirming,
    clearDisabled: records.length === 0,
    handleClear,
    deleteRecord,
    sendRecords,
    resetClearConfirm,
  };
}
