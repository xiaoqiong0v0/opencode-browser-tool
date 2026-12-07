import { contextBridge } from "electron";
import { createOverlayControl } from "./overlay-control.js";

// 独立覆盖层文档（bt-ui://overlay）的 preload。P1 主窗口把覆盖层作为宿主 DOM，
// 这里保留同样的能力，避免未来需要独立渲染时改协议。
contextBridge.exposeInMainWorld("btOverlay", createOverlayControl());
