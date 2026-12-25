// 主题模式：本地持久化 + 应用到 html[data-theme] + 监听主进程广播 theme-changed。
import { useCallback, useEffect, useRef, useState } from "react";
import { btInvoke, btListen } from "../api/bt.ts";
import { applyTheme, getTheme, normalizeThemeMode, saveTheme, type ThemeModeValue } from "../lib/theme.ts";

export interface ThemeApi {
  mode: string;
  setMode: (mode: string) => void;
}

/**
 * 初始化主题与监听：挂载即应用已保存模式，系统深浅色变化时 auto 实时跟随，
 * 收到 theme-changed 时应用并同步下拉所示模式。
 */
export function useTheme(): ThemeApi {
  const [mode, setModeState] = useState<string>(() => getTheme());
  const modeRef = useRef(mode);
  modeRef.current = mode;

  const apply = useCallback((next: string) => {
    const normalized = normalizeThemeMode(next);
    modeRef.current = normalized;
    setModeState(normalized);
    applyTheme(normalized);
  }, []);

  useEffect(() => {
    const initial = normalizeThemeMode(modeRef.current);
    applyTheme(initial);
    // 首帧上报主进程（preload 顶部读取 localStorage 的兜底）。
    void btInvoke("panel_set_theme", { theme: initial }).catch((e) =>
      console.error("[theme] report initial theme failed:", e),
    );
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const onSystemChange = () => {
      if (normalizeThemeMode(modeRef.current) === "auto") applyTheme("auto");
    };
    media.addEventListener("change", onSystemChange);
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void btListen<unknown>("theme-changed", (event) => {
      apply(String(event.payload ?? "auto"));
    })
      .then((off) => {
        if (cancelled) off();
        else dispose = off;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      media.removeEventListener("change", onSystemChange);
      dispose?.();
    };
  }, [apply]);

  /** 切换主题：持久化 + 立即应用 + 上报主进程（更新窗口与 guest 底色）。 */
  const setMode = useCallback(
    (next: string) => {
      const normalized: ThemeModeValue = normalizeThemeMode(next);
      saveTheme(normalized);
      apply(normalized);
      void btInvoke("panel_set_theme", { theme: normalized }).catch((e) =>
        console.error("[theme] set theme failed:", e),
      );
    },
    [apply],
  );

  return { mode, setMode };
}
