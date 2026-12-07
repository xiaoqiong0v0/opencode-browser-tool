// 2.0 UI 桥：只经 preload 暴露的 window.bt（Transport 视图 API + 窗口壳 IPC）。
// 保留 Tauri 的 invoke/listen/emit 形状，避免面板/工具栏/覆盖层代码大改。
// 未注入 window.bt（纯浏览器打开）时给出明确错误，不静默降级。

export interface BtWindowBridge {
  minimize(): Promise<unknown>;
  maximize(): Promise<unknown>;
  unmaximize(): Promise<unknown>;
  close(): Promise<unknown>;
  toggleMaximize(): Promise<unknown>;
  isMaximized(): Promise<boolean>;
  onResized(handler: () => void): Promise<() => void>;
}

export interface BtBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>;
  emit(event: string, payload?: unknown): Promise<void>;
  window: BtWindowBridge;
}

declare global {
  interface Window {
    bt?: BtBridge;
  }
}

function bridge(): BtBridge {
  const bt = window.bt;
  if (!bt) throw new Error("window.bt is not available (BT_UI_BRIDGE_MISSING)");
  return bt;
}

/** 调用视图/命令 API（与 @tauri-apps/api/core 的 invoke 同签名）。 */
export function btInvoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  return bridge().invoke<T>(command, args);
}

/** 订阅 Transport 视图事件（与 @tauri-apps/api/event 的 listen 同签名）。 */
export function btListen<T>(
  event: string,
  handler: (event: { payload: T }) => void,
): Promise<() => void> {
  return bridge().listen<T>(event, handler);
}

/** 向覆盖层/面板提交本地事件（覆盖层用 `overlay-input` 提交命中/草稿）。 */
export function btEmit(event: string, payload?: unknown): Promise<void> {
  return bridge().emit(event, payload);
}

/** 窗口壳（最小化/最大化/关闭/尺寸变化）。 */
export function btWindow(): BtWindowBridge {
  return bridge().window;
}
