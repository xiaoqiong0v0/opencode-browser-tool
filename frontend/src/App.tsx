// 2.0 宿主页根组件：工具栏 / guest 容器 / 遮罩 / 面板 / 覆盖层 / toast。
import { useEffect, useMemo, useRef, useState } from "react";
import { Overlay } from "./components/Overlay.tsx";
import { Panel } from "./components/Panel.tsx";
import { Scrim } from "./components/Scrim.tsx";
import { Toast } from "./components/Toast.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { createToastController, ToastContext, type ToastState } from "./hooks/useToast.ts";
import { useDownloadBadge } from "./hooks/useDownloadBadge.ts";
import { useTabs } from "./hooks/useTabs.ts";
import { useTheme } from "./hooks/useTheme.ts";

export function App() {
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const notify = useMemo(() => createToastController(setToast, toastTimer), []);
  const toastValue = useMemo(() => ({ toast, notify }), [toast, notify]);
  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );

  const tabsApi = useTabs();
  const theme = useTheme();
  const badge = useDownloadBadge();

  return (
    <ToastContext.Provider value={toastValue}>
      <div id="host">
        <Toolbar tabsApi={tabsApi} badge={badge} />
        {/* preload 为每个标签动态增删 <webview>；React 只保留容器 */}
        <div id="guest" />
        <Scrim />
        <Panel panelOpen={tabsApi.state.panel_open} theme={theme} />
        <Overlay />
        <Toast />
        {/* #bt-toast 的 class / textContent 由 preload 的 showNotice 直接操作原生 DOM，React 只保留占位节点、不改 props */}
        <div id="bt-toast" role="status" aria-live="polite" />
      </div>
    </ToastContext.Provider>
  );
}
