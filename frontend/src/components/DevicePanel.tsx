// 侧边面板配置页：外观（主题）/ 设备预设 / 下载保存目录 / 开发者工具。
import { FolderOpen, RotateCcw, Save, Wrench } from "lucide-react";
import type { DevicePreset, DirMessage } from "../hooks/usePanel.ts";
import type { ThemeApi } from "../hooks/useTheme.ts";

export interface DevicePanelProps {
  theme: ThemeApi;
  devices: DevicePreset[];
  selectedDevice: string;
  onDeviceChange: (name: string) => void;
  dirInput: string;
  onDirInputChange: (value: string) => void;
  dirMsg: DirMessage;
  onSaveDir: () => void;
  onResetDir: () => void;
  onOpenDir: () => void;
  devtoolsActive: boolean;
  onToggleDevtools: () => void;
}

/** 配置页内容（设备预设 / 主题 / 下载目录 / 开发者工具）。 */
export function DevicePanel(props: DevicePanelProps) {
  return (
    <>
      <h3>外观</h3>
      <select id="theme-select" value={props.theme.mode} onChange={(e) => props.theme.setMode(e.target.value)}>
        <option value="auto">跟随系统</option>
        <option value="light">浅色</option>
        <option value="dark">深色</option>
      </select>
      <h3>设备预设</h3>
      <select
        id="device-select"
        value={props.selectedDevice}
        onChange={(e) => props.onDeviceChange(e.target.value)}
      >
        <option value="__default__">默认</option>
        {props.devices.map((device) => (
          <option key={device.name} value={device.name}>
            {`${device.name} (${device.width}x${device.height})`}
          </option>
        ))}
      </select>
      <h3>下载</h3>
      <input
        id="download-dir-input"
        type="text"
        spellCheck={false}
        autoComplete="off"
        placeholder="下载保存目录（绝对路径）"
        value={props.dirInput}
        onChange={(e) => props.onDirInputChange(e.target.value)}
      />
      <div className="dl-dir-actions">
        <button id="btn-download-dir-save" type="button" onClick={props.onSaveDir}>
          <Save />
          保存
        </button>
        <button id="btn-download-dir-reset" type="button" onClick={props.onResetDir}>
          <RotateCcw />
          恢复默认
        </button>
        <button id="btn-download-dir-open" type="button" onClick={props.onOpenDir}>
          <FolderOpen />
          打开文件夹
        </button>
      </div>
      <div
        id="download-dir-msg"
        className={"dl-dir-msg" + (props.dirMsg.msg && props.dirMsg.ok ? " ok" : "")}
        hidden={!props.dirMsg.msg}
      >
        {props.dirMsg.msg}
      </div>
      <h3>工具</h3>
      <div className="row">
        <button
          id="btn-devtools"
          className={props.devtoolsActive ? "active" : undefined}
          onClick={props.onToggleDevtools}
        >
          <Wrench />
          开发者工具
        </button>
      </div>
    </>
  );
}
