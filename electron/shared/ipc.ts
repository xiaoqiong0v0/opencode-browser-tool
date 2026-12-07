/**
 * 主进程 ↔ 宿主页的标签托管 IPC 契约。
 *
 * 宿主页（承载 panel.html 的渲染进程）持有全部 `<webview>` 元素；主进程只发
 * 增/删/切换指令，并在 `did-attach-webview` 拿到 guest WebContents 后经
 * `webContents.fromId` 接管。本文件只放通道名与载荷类型，不放状态、不碰 Electron。
 */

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
