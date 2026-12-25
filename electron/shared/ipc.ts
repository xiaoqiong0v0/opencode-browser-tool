/**
 * 主进程 ↔ 宿主页的标签托管 IPC 契约。
 *
 * 宿主页（bt-ui://app 渲染进程）持有全部 `<webview>` 元素；主进程只发
 * 增/删/切换指令，并在 `did-attach-webview` 拿到 guest WebContents 后经
 * `webContents.fromId` 接管。本文件只放通道名与载荷类型，不放状态、不碰 Electron。
 */

import type { ThemeMode } from "./theme.js";

/** 标签托管通道名（主进程 → 宿主页）。 */
export const TAB_HOST_CHANNELS = {
  /** 新建一个标签并加载 url。 */
  create: "bt:tabs:create",
  /** 显示该标签、隐藏其余。 */
  activate: "bt:tabs:activate",
  /** 移除该标签对应的 `<webview>`。 */
  close: "bt:tabs:close",
} as const;

/** 新建标签请求。 */
export interface TabHostCreateRequest {
  tabId: number;
  url: string;
}

/** 显示/关闭标签请求。 */
export interface TabHostTabRequest {
  tabId: number;
}

/** 主进程 → 宿主页：覆盖层提示（show_notification）。 */
export const NOTICE_CHANNEL = "bt:notice";

/** 提示载荷；type 与 1.x 同口径（ok/info/warn/error 等）。 */
export interface NoticePayload {
  message: string;
  type: string;
}

/**
 * 主进程 → 宿主页：面板/批注记录状态已变化（事件驱动，替代常驻轮询）。
 *
 * 只带轻量字段：`panel_open` 用于同步面板显隐；records/modes 由宿主页在
 * 存在对应订阅者时收到事件后自行拉一次（无订阅者不拉）。
 */
export const PANEL_CHANGED_CHANNEL = "bt:panel-changed";

export interface PanelChangedPayload {
  panel_open: boolean;
}

/** 宿主页 → 主进程：主题模式变化（主进程据此解析实际主题并更新窗口/guest 背景）。 */
export const THEME_CHANNEL = "bt:set-theme";

export interface ThemePayload {
  mode: ThemeMode;
}
