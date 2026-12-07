/**
 * Driver 层入口：宿主页 `<webview>` 多标签 + CDP + Electron 原生下载。
 *
 * 每个标签有独立命令总线/事件源；主进程经 `webContents.fromId(guestId)` 拿到
 * 页面 guest。Ops 只经 shared/types 的 Driver 接口访问。
 */
export { createElectronDriver } from "./tabs.js";
