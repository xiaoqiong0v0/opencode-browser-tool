// 工具栏：顶部标签条 + 导航/地址栏/功能按钮（批注/截图/下载/面板）。
import { useCallback } from "react";
import { btInvoke } from "../api/bt.ts";
import type { DownloadBadgeApi } from "../hooks/useDownloadBadge.ts";
import type { TabItem, TabsApi } from "../hooks/useTabs.ts";
import { ActionsBar } from "./ActionsBar.tsx";
import { TabStrip } from "./TabStrip.tsx";

export interface ToolbarProps {
  tabsApi: TabsApi;
  badge: DownloadBadgeApi;
}

/** 顶部工具栏容器（#bt-toolbar，高度 72px 与 WINDOW_TOOLBAR_HEIGHT 一致）。 */
export function Toolbar({ tabsApi, badge }: ToolbarProps) {
  const { state, modes, setModes, setPanelOpenLocal, refresh } = tabsApi;
  const activeTab = state.tabs.find((tab) => tab.id === state.active);

  /** 面板打开时先收起面板（新建/切换标签、地址栏回车导航时调用）。 */
  const closePanelIfOpen = useCallback(() => {
    if (!state.panel_open) return;
    setPanelOpenLocal(false);
    void btInvoke("toolbar_close_panel").catch(() => {});
  }, [state.panel_open, setPanelOpenLocal]);

  const newTab = useCallback(() => {
    closePanelIfOpen();
    void btInvoke("toolbar_new_tab", {})
      .then(() => refresh())
      .catch(() => {});
  }, [closePanelIfOpen, refresh]);

  const switchTab = useCallback(
    (id: number) => {
      closePanelIfOpen();
      void btInvoke("toolbar_switch_tab", { id })
        .then(() => refresh())
        .catch(() => {});
    },
    [closePanelIfOpen, refresh],
  );

  const closeTab = useCallback(
    (id: number) => {
      void btInvoke("toolbar_close_tab", { id })
        .then(() => refresh())
        .catch(() => {});
    },
    [refresh],
  );

  const togglePanel = useCallback(() => {
    void btInvoke<boolean>("toolbar_toggle_panel")
      .then((open) => setPanelOpenLocal(open))
      .catch(() => {});
  }, [setPanelOpenLocal]);

  const toggleAnnotate = useCallback(() => {
    void btInvoke<boolean>("panel_cmd", { cmd: "toggle-annotate" })
      .then((on) => setModes((prev) => ({ ...prev, annotate: on })))
      .catch(() => {});
  }, [setModes]);

  const shotNow = useCallback(() => {
    void btInvoke<boolean>("panel_cmd", { cmd: "shot-now" })
      .then(() => {
        // 如果面板开着，关闭它（截图预览在 overlay 显示）
        if (state.panel_open) {
          void btInvoke<boolean>("toolbar_toggle_panel")
            .then((open) => setPanelOpenLocal(open))
            .catch(() => {});
        }
      })
      .catch(() => {});
  }, [setPanelOpenLocal, state.panel_open]);

  const showDownloads = useCallback(() => {
    badge.clearUnread();
    void btInvoke("panel_show_downloads").catch((e) => {
      console.warn("[toolbar] panel_show_downloads failed:", e);
    });
  }, [badge]);

  return (
    <div id="bt-toolbar">
      <TabStrip
        tabs={state.tabs}
        active={state.active}
        onNewTab={newTab}
        onSwitchTab={switchTab}
        onCloseTab={closeTab}
      />
      <ActionsBar
        activeTab={activeTab as TabItem | undefined}
        refresh={refresh}
        modes={modes}
        panelOpen={state.panel_open}
        badge={badge}
        onTogglePanel={togglePanel}
        onToggleAnnotate={toggleAnnotate}
        onShotNow={shotNow}
        onShowDownloads={showDownloads}
        closePanelIfOpen={closePanelIfOpen}
      />
    </div>
  );
}
