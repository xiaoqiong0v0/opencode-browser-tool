// 侧边面板：顶部 tab（AI 功能区 / 配置）+ 记录列表 + 下载列表 + 配置页。
// #bt-panel 的 open 类与 aria-hidden 由 preload 管理（React 不改写这些属性）。
import { Bot, Download, List, Settings, X } from "lucide-react";
import { useDownloads } from "../hooks/useDownloads.ts";
import { usePanel } from "../hooks/usePanel.ts";
import { useRecords } from "../hooks/useRecords.ts";
import type { ThemeApi } from "../hooks/useTheme.ts";
import { DevicePanel } from "./DevicePanel.tsx";
import { DownloadList } from "./DownloadList.tsx";
import { RecordList } from "./RecordList.tsx";

export interface PanelProps {
  panelOpen: boolean;
  theme: ThemeApi;
}

export function Panel({ panelOpen, theme }: PanelProps) {
  const recordsApi = useRecords();
  const panelApi = usePanel({ panelOpen, onResetClearConfirm: recordsApi.resetClearConfirm });
  const downloadsApi = useDownloads({
    panelOpen,
    activeTab: panelApi.activeTab,
    activeView: panelApi.activeView,
    refreshToken: panelApi.downloadsRefreshToken,
  });
  const { activeTab, activeView } = panelApi;

  return (
    <aside id="bt-panel">
      <div id="panel-app">
        <div className="head">
          <h3>bt-shell 面板</h3>
          <button id="btn-panel-close" title="收起面板" onClick={panelApi.closePanel}>
            <X />
          </button>
        </div>
        <div className="tabs">
          <button
            id="tab-ai"
            className={"tab-btn" + (activeTab === "ai" ? " active" : "")}
            onClick={() => panelApi.switchTab("ai")}
          >
            <Bot />
            AI 功能
          </button>
          <button
            id="tab-config"
            className={"tab-btn" + (activeTab === "config" ? " active" : "")}
            onClick={() => panelApi.switchTab("config")}
          >
            <Settings />
            配置
          </button>
        </div>
        <div id="tab-ai-pane" className="pane" hidden={activeTab !== "ai"}>
          <div id="view-nav" className="view-nav" role="tablist" aria-label="面板视图">
            <button
              id="btn-view-records"
              className={"view-nav-btn" + (activeView === "records" ? " active" : "")}
              type="button"
              role="tab"
              aria-selected={activeView === "records" ? "true" : "false"}
              aria-controls="view-records-pane"
              title="记录"
              aria-label="记录"
              onClick={() => panelApi.switchView("records")}
            >
              <List />
              <span className="view-nav-label">记录</span>
            </button>
            <button
              id="btn-view-downloads"
              className={"view-nav-btn" + (activeView === "downloads" ? " active" : "")}
              type="button"
              role="tab"
              aria-selected={activeView === "downloads" ? "true" : "false"}
              aria-controls="view-downloads-pane"
              title="下载"
              aria-label="下载"
              onClick={() => panelApi.switchView("downloads")}
            >
              <Download />
              <span className="view-nav-label">下载</span>
            </button>
          </div>
          <div id="view-records-pane" className="view-pane" role="tabpanel" hidden={activeView !== "records"}>
            <RecordList
              records={recordsApi.records}
              confirming={recordsApi.confirming}
              clearDisabled={recordsApi.clearDisabled}
              onClear={recordsApi.handleClear}
              onDelete={recordsApi.deleteRecord}
              onSend={recordsApi.sendRecords}
            />
          </div>
          <div id="view-downloads-pane" className="view-pane" role="tabpanel" hidden={activeView !== "downloads"}>
            <DownloadList
              snapshot={downloadsApi.snapshot}
              total={downloadsApi.total}
              expandedDirs={downloadsApi.expandedDirs}
              busyIds={downloadsApi.busyIds}
              onToggleGroup={downloadsApi.toggleGroup}
              onCancel={downloadsApi.cancelDownload}
              onDelete={downloadsApi.deleteDownload}
              onOpenDir={panelApi.openDownloadDirFromRow}
            />
          </div>
        </div>
        <div id="tab-config-pane" className="pane" hidden={activeTab !== "config"}>
          <DevicePanel
            theme={theme}
            devices={panelApi.devices}
            selectedDevice={panelApi.selectedDevice}
            onDeviceChange={panelApi.setDevice}
            dirInput={panelApi.dirInput}
            onDirInputChange={panelApi.setDirInput}
            dirMsg={panelApi.dirMsg}
            onSaveDir={panelApi.saveDownloadDir}
            onResetDir={panelApi.resetDownloadDir}
            onOpenDir={panelApi.openDownloadDirConfig}
            devtoolsActive={panelApi.devtoolsActive}
            onToggleDevtools={panelApi.toggleDevtools}
          />
        </div>
      </div>
    </aside>
  );
}
