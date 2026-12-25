// 工具栏标签状态：初始拉取 toolbar_state，之后由 tabs-changed 事件驱动（preload 保底轮询）。
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { btInvoke, btListen } from "../api/bt.ts";

/** 标签视图模型 */
export interface TabItem {
  id: number;
  url: string;
  title: string;
  icon: string;
  errored?: boolean;
  loading?: boolean;
}

/** 工具栏状态（toolbar_state / tabs-changed 载荷） */
export interface ToolbarState {
  tabs: TabItem[];
  active: number;
  panel_open: boolean;
}

/** 批注 / 截图模式激活态 */
export interface ViewModes {
  annotate: boolean;
  shot: boolean;
}

export interface TabsApi {
  state: ToolbarState;
  modes: ViewModes;
  setModes: Dispatch<SetStateAction<ViewModes>>;
  setPanelOpenLocal: (open: boolean) => void;
  refresh: () => Promise<void>;
}

const INITIAL_STATE: ToolbarState = { tabs: [], active: 0, panel_open: false };

/** 归一化标签载荷（容错缺失/类型不符字段）。 */
function normalizeToolbarState(raw: unknown): ToolbarState | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { tabs?: unknown; active?: unknown; panel_open?: unknown };
  if (!Array.isArray(value.tabs)) return null;
  const tabs: TabItem[] = value.tabs.map((entry) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    return {
      id: Number(item.id) || 0,
      url: typeof item.url === "string" ? item.url : "",
      title: typeof item.title === "string" ? item.title : "",
      icon: typeof item.icon === "string" ? item.icon : "",
      errored: item.errored === true,
      loading: item.loading === true,
    };
  });
  return {
    tabs,
    active: Number(value.active) || 0,
    panel_open: value.panel_open === true,
  };
}

/**
 * 订阅标签状态与批注/截图模式，并暴露初始刷新。
 *
 * 监听先注册再 refresh，避免首帧事件早于订阅丢失。
 */
export function useTabs(): TabsApi {
  const [state, setState] = useState<ToolbarState>(INITIAL_STATE);
  const [modes, setModes] = useState<ViewModes>({ annotate: false, shot: false });
  const disposedRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const next = normalizeToolbarState(await btInvoke<ToolbarState>("toolbar_state"));
      if (next) setState(next);
    } catch {
      // 服务未就绪时忽略
    }
  }, []);

  useEffect(() => {
    disposedRef.current = false;
    let offTabs: (() => void) | null = null;
    let offModes: (() => void) | null = null;
    void (async () => {
      try {
        offTabs = await btListen<ToolbarState>("tabs-changed", (event) => {
          const next = normalizeToolbarState(event.payload);
          if (next) setState(next);
        });
      } catch {
        // 事件通道不可用时忽略
      }
      try {
        offModes = await btListen<{ annotate?: unknown; shot?: unknown }>("annotate-state", (event) => {
          setModes({ annotate: event.payload?.annotate === true, shot: event.payload?.shot === true });
        });
      } catch {
        // 事件通道不可用时忽略
      }
      if (disposedRef.current) {
        offTabs?.();
        offModes?.();
        return;
      }
      void refresh();
    })();
    return () => {
      disposedRef.current = true;
      offTabs?.();
      offModes?.();
    };
  }, [refresh]);

  const setPanelOpenLocal = useCallback((open: boolean) => {
    setState((prev) => (prev.panel_open === open ? prev : { ...prev, panel_open: open }));
  }, []);

  return { state, modes, setModes, setPanelOpenLocal, refresh };
}
