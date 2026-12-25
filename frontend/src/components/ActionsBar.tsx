// 导航行：后退/前进/刷新 + 地址栏 + 批注/截图/下载/面板按钮。
import { ArrowLeft, ArrowRight, Camera, Download, PenLine, RotateCw, Settings, X } from "lucide-react";
import { btInvoke } from "../api/bt.ts";
import type { DownloadBadgeApi } from "../hooks/useDownloadBadge.ts";
import type { TabItem, ViewModes } from "../hooks/useTabs.ts";
import { AddressBar } from "./AddressBar.tsx";

export interface ActionsBarProps {
  activeTab: TabItem | undefined;
  refresh: () => Promise<void>;
  modes: ViewModes;
  panelOpen: boolean;
  badge: DownloadBadgeApi;
  onTogglePanel: () => void;
  onToggleAnnotate: () => void;
  onShotNow: () => void;
  onShowDownloads: () => void;
  closePanelIfOpen: () => void;
}

export function ActionsBar(props: ActionsBarProps) {
  const { activeTab, refresh, modes, panelOpen, badge } = props;
  /** 当前标签加载中：刷新按钮变为停止按钮（X）。 */
  const loading = activeTab?.loading === true;
  const nav = (command: string) => {
    void btInvoke(command)
      .then(() => refresh())
      .catch(() => {});
  };
  return (
    <div id="nav-row">
      <div id="btn-back" className="nav-btn" title="后退" onClick={() => nav("toolbar_go_back")}>
        <ArrowLeft />
      </div>
      <div id="btn-forward" className="nav-btn" title="前进" onClick={() => nav("toolbar_go_forward")}>
        <ArrowRight />
      </div>
      <div
        id="btn-reload"
        className={"nav-btn" + (loading ? " loading" : "")}
        title={loading ? "停止加载" : "刷新"}
        onClick={() => nav(loading ? "toolbar_stop" : "toolbar_reload")}
      >
        {loading ? <X /> : <RotateCw />}
      </div>
      <AddressBar activeTab={activeTab} refresh={refresh} closePanelIfOpen={props.closePanelIfOpen} />
      <button
        id="btn-annotate"
        className={"tool-btn" + (modes.annotate ? " active" : "")}
        title="批注模式(点击元素标注)"
        onClick={props.onToggleAnnotate}
      >
        <PenLine />
        <span className="btn-label">批注</span>
      </button>
      <button
        id="btn-shot"
        className={"tool-btn" + (modes.shot ? " active" : "")}
        title="立即截图"
        onClick={props.onShotNow}
      >
        <Camera />
        <span className="btn-label">截图</span>
      </button>
      <button
        id="btn-downloads"
        className="tool-btn"
        title={badge.buttonTitle}
        onClick={props.onShowDownloads}
      >
        <Download />
        <span className="btn-label">下载</span>
        <span id="dl-badge" ref={badge.badgeRef} className="dl-badge" hidden={badge.hidden}>
          {badge.badgeText}
        </span>
      </button>
      <button
        id="btn-panel"
        className={panelOpen ? "active" : undefined}
        title="功能面板"
        onClick={props.onTogglePanel}
      >
        <Settings />
        <span className="btn-label">面板</span>
      </button>
    </div>
  );
}
