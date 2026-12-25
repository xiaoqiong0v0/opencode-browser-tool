// 统一通知气泡状态（面板 / 覆盖层共用 #toast 元素）。
// 3 秒自动淡出；type: ok | bad | err（未知值按 ok 处理）。
import { createContext, useContext } from "react";

/** toast 类型 */
export type ToastKind = "ok" | "bad" | "err";

/** 当前 toast 展示状态 */
export interface ToastState {
  message: string;
  kind: ToastKind;
  /** 每次 notify 递增，用于重启隐藏定时器（相同文案也能重新显示） */
  seq: number;
}

/** 通知控制器 */
export interface ToastController {
  toast: ToastState | null;
  notify: (message: string, type?: string) => void;
}

/** toast 停留时长（ms） */
const TOAST_MS = 3000;

/** 归一化 toast 类型（与旧实现一致：非 ok/bad/err 一律按 ok）。 */
export function normalizeToastKind(type: string | undefined): ToastKind {
  return type === "bad" || type === "err" ? type : "ok";
}

/** toast React 上下文（由 App 提供）。 */
export const ToastContext = createContext<ToastController>({
  toast: null,
  notify: () => {},
});

/** 读取当前 toast 控制器（面板 / 覆盖层共用）。 */
export function useToast(): ToastController {
  return useContext(ToastContext);
}

/** 创建 toast 状态机（定时器由调用方清理）。 */
export function createToastController(
  setToast: (next: ToastState | null) => void,
  timerRef: { current: ReturnType<typeof setTimeout> | null },
): ToastController["notify"] {
  let seq = 0;
  return (message, type) => {
    seq += 1;
    setToast({ message, kind: normalizeToastKind(type), seq });
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setToast(null);
    }, TOAST_MS);
  };
}
