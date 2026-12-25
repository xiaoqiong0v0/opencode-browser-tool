// 标签条：标签胶囊 + 溢出折叠展开箭头 + 标签下拉列表 + 新建标签 + 自绘窗口按钮。
// 折叠态 / 下拉位置 / 窗口最大化图标均按旧实现逐项对齐。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { ChevronDown, Copy, Globe, Minus, Plus, Square, X } from "lucide-react";
import { btWindow } from "../api/bt.ts";
import { postApi } from "../api/http.ts";
import type { TabItem } from "../hooks/useTabs.ts";

export interface TabStripProps {
  tabs: TabItem[];
  active: number;
  onNewTab: () => void;
  onSwitchTab: (id: number) => void;
  onCloseTab: (id: number) => void;
}

interface TabChipProps {
  tab: TabItem;
  active: boolean;
  onSwitch: (id: number) => void;
  onClose: (id: number) => void;
}

/** 单个标签胶囊（图标 + 标题 + 关闭 + 底部连接条）。 */
function TabChip({ tab, active, onSwitch, onClose }: TabChipProps) {
  const [iconFailed, setIconFailed] = useState(false);
  useEffect(() => setIconFailed(false), [tab.icon]);
  const label = tab.title || tab.url || "新标签页";
  return (
    <div
      className={"tab" + (active ? " active" : "")}
      title={tab.url}
      onClick={() => {
        if (!active) onSwitch(tab.id);
      }}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        onClose(tab.id);
      }}
    >
      <div className="tab-top">
        <span className="tab-fav">
          {tab.icon && !iconFailed ? (
            <img
              src={tab.icon}
              style={{ width: 14, height: 14 }}
              onError={() => setIconFailed(true)}
              alt=""
            />
          ) : (
            <Globe />
          )}
        </span>
        <span className="tab-title">{label}</span>
        <span
          className="tab-close"
          onClick={(event) => {
            event.stopPropagation();
            onClose(tab.id);
          }}
        >
          <X />
        </span>
      </div>
      <div className="tab-link" />
    </div>
  );
}

/** 标签条 + 标签下拉 + 自绘窗口按钮。 */
export function TabStrip(props: TabStripProps) {
  const { tabs, active, onNewTab, onSwitchTab, onCloseTab } = props;
  const [folded, setFolded] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [listTabs, setListTabs] = useState<TabItem[]>(tabs);
  const [listActive, setListActive] = useState(active);
  const [listPos, setListPos] = useState({ left: 0, top: 0 });
  const [resizeTick, setResizeTick] = useState(0);
  const [maximized, setMaximized] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const tabRowRef = useRef<HTMLDivElement>(null);
  const tabExpandRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const listOpenRef = useRef(false);
  listOpenRef.current = listOpen;

  const updateOverflow = useCallback(() => {
    const tabsEl = tabsRef.current;
    if (!tabsEl) return;
    const overflowing = tabsEl.scrollWidth > tabsEl.clientWidth;
    setFolded(overflowing);
    if (!overflowing) {
      tabsEl.scrollLeft = 0;
      setListOpen(false);
      return;
    }
    const activeEl = tabsEl.querySelector<HTMLElement>(".tab.active");
    if (!activeEl) return;
    const container = tabsEl.getBoundingClientRect();
    const rect = activeEl.getBoundingClientRect();
    if (rect.left < container.left) tabsEl.scrollLeft -= container.left - rect.left;
    else if (rect.right > container.right) tabsEl.scrollLeft += rect.right - container.right;
  }, []);

  useLayoutEffect(() => {
    updateOverflow();
  }, [tabs, active, updateOverflow]);

  // 列表打开期间同步标签标题/激活项；若结构变化（增删标签）由 keyed 渲染更新
  useEffect(() => {
    if (!listOpen) return;
    setListTabs(tabs);
    setListActive(active);
  }, [tabs, active, listOpen]);

  /** 定位下拉列表在箭头下方（可超出工具栏高度），并避免超出窗口右缘。 */
  useLayoutEffect(() => {
    if (!listOpen) return;
    const list = tabListRef.current;
    const row = tabRowRef.current;
    const anchor = tabExpandRef.current;
    if (!list || !row || !anchor) return;
    const rowRect = row.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const listWidth = list.offsetWidth;
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    let left = anchorRect.left - rowRect.left;
    const maxLeft = viewportWidth - rowRect.left - listWidth - 8;
    if (left > maxLeft) left = maxLeft;
    if (left < 4) left = 4;
    setListPos({
      left: Math.round(left),
      top: Math.round(anchorRect.bottom - rowRect.top + 2),
    });
    const activeEl = list.querySelector<HTMLElement>(".tab-item.active");
    if (activeEl) {
      const top = activeEl.offsetTop;
      const bottom = top + activeEl.offsetHeight;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    }
  }, [listOpen, listTabs, listActive, resizeTick]);

  const closeTabList = useCallback(() => setListOpen(false), []);

  /** 展开标签列表下拉：先用缓存渲染，再从 /api/tabs 拉最新快照刷新。 */
  const openTabList = useCallback(() => {
    setListOpen(true);
    setListTabs(tabs);
    setListActive(active);
    void postApi("/api/tabs", {}, "toolbar")
      .then((resp) => {
        const raw = resp?.data?.tabs;
        if (!Array.isArray(raw) || !listOpenRef.current) return;
        const next: TabItem[] = raw.map((entry: Record<string, unknown>) => ({
          id: Number(entry.id),
          url: typeof entry.url === "string" ? entry.url : "",
          title: typeof entry.title === "string" ? entry.title : "",
          icon: typeof entry.icon === "string" ? entry.icon : "",
        }));
        const activeEntry = raw.find((entry: Record<string, unknown>) => entry.active === true);
        setListTabs(next);
        setListActive(activeEntry ? Number(activeEntry.id) : active);
      })
      .catch(() => {
        // 接口不可用时退回已缓存的标签状态
      });
  }, [tabs, active]);

  // 点外部收起下拉 + Esc 收起（箭头自身交给 click 切换，避免先关后开）
  useEffect(() => {
    if (!listOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (tabListRef.current?.contains(target) || tabExpandRef.current?.contains(target))) return;
      closeTabList();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeTabList();
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [listOpen, closeTabList]);

  // 窗口尺寸变化：重新判断溢出并定位下拉
  useEffect(() => {
    const onResize = () => {
      updateOverflow();
      setResizeTick((value) => value + 1);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [updateOverflow]);

  // 自绘窗口控件：初始与尺寸变化时同步最大化图标
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | null = null;
    const win = btWindow();
    const refreshMax = async () => {
      try {
        setMaximized(await win.isMaximized());
      } catch {
        // 查询失败时保持默认图标
      }
    };
    void refreshMax();
    void win
      .onResized(() => void refreshMax())
      .then((dispose) => {
        if (disposed) dispose();
        else off = dispose;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      off?.();
    };
  }, []);

  /** 切换最大化/还原；失败静默忽略。 */
  const toggleMaximize = useCallback(async () => {
    try {
      const win = btWindow();
      if (await win.isMaximized()) await win.unmaximize();
      else await win.maximize();
    } catch {
      // 忽略
    }
    try {
      setMaximized(await btWindow().isMaximized());
    } catch {
      // 忽略
    }
  }, []);

  const onBlankDblClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".tab, button, input, #win-btns, #btn-add, .fold-btn")) return;
      if (document.documentElement.dataset.frame !== "custom") return;
      event.preventDefault();
      void toggleMaximize();
    },
    [toggleMaximize],
  );

  const winAction = useCallback((action: "minimize" | "close") => {
    try {
      const win = btWindow();
      if (action === "minimize") void win.minimize().catch(() => {});
      else void win.close().catch(() => {});
    } catch {
      // 忽略
    }
  }, []);

  return (
    <div
      id="tab-row"
      ref={tabRowRef}
      className={folded ? "folded" : ""}
      onDoubleClick={(event) => {
        if (event.target === event.currentTarget) onBlankDblClick(event);
      }}
    >
      <div id="tabs" ref={tabsRef}>
        {tabs.map((tab) => (
          <TabChip
            key={tab.id}
            tab={tab}
            active={tab.id === active}
            onSwitch={onSwitchTab}
            onClose={onCloseTab}
          />
        ))}
      </div>
      <div
        id="tab-expand"
        ref={tabExpandRef}
        className={"fold-btn" + (listOpen ? " open" : "")}
        title="展开标签列表"
        role="button"
        aria-label="展开标签列表"
        aria-haspopup="listbox"
        aria-expanded={listOpen ? "true" : "false"}
        hidden={!folded}
        onClick={() => {
          if (listOpen) closeTabList();
          else openTabList();
        }}
      >
        <ChevronDown />
      </div>
      <div id="btn-add" title="新建标签" onClick={onNewTab}>
        <Plus />
      </div>
      <div id="drag-zone" onDoubleClick={onBlankDblClick} />
      <div id="win-btns">
        <div id="win-min" className="win-btn" title="最小化" onClick={() => winAction("minimize")}>
          <Minus />
        </div>
        <div
          id="win-max"
          className="win-btn"
          title={maximized ? "还原" : "最大化"}
          aria-label={maximized ? "还原" : "最大化"}
          onClick={() => void toggleMaximize()}
        >
          {maximized ? <Copy /> : <Square />}
        </div>
        <div id="win-close" className="win-btn" title="关闭" onClick={() => winAction("close")}>
          <X />
        </div>
      </div>
      <div
        id="tab-list"
        ref={tabListRef}
        role="listbox"
        aria-label="标签列表"
        hidden={!listOpen}
        style={listOpen ? { left: listPos.left, top: listPos.top } : undefined}
      >
        {listTabs.map((tab) => {
          const isActive = tab.id === listActive;
          return (
            <div
              key={tab.id}
              className={"tab-item" + (isActive ? " active" : "")}
              role="option"
              aria-selected={isActive ? "true" : "false"}
              data-tab-id={String(tab.id)}
              title={tab.url}
              onClick={() => {
                closeTabList();
                if (!isActive) onSwitchTab(tab.id);
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) return;
                event.preventDefault();
                onCloseTab(tab.id);
              }}
            >
              <span className="tab-item-title">{tab.title || tab.url || "新标签页"}</span>
              <span
                className="tab-item-close"
                title="关闭标签"
                onClick={(event) => {
                  event.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                <X />
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
