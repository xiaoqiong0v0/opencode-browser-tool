import { screen, type BrowserWindow, type Rectangle, type WebContents } from "electron";
import type { DevtoolsResult, ResizeResult, WindowDriver } from "../shared/types.js";
import { NOTICE_CHANNEL, type NoticePayload } from "../shared/ipc.js";

/** 内容区下限（逻辑像素），与 1.x 同口径。 */
export const WINDOW_CONTENT_MIN = 360;
/** 工具栏高度（逻辑像素）：窗口高 = 内容高 + 该值。 */
export const WINDOW_TOOLBAR_HEIGHT = 72;

export interface WindowDriverDeps {
  win: BrowserWindow;
  /** 当前激活标签的 guest WebContents（可能为空）。 */
  activeContents(): WebContents | null;
  /** DevTools 关闭后确保 CDP 仍可用（幂等；重复调用不重复订阅事件）。 */
  resumeCdp(): Promise<void>;
}

function clampDimension(value: number, fallback = 0): number {
  const raw = Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(raw, WINDOW_CONTENT_MIN);
}

/**
 * 窗口壳原语：尺寸、可见性、DevTools 与宿主提示。
 *
 * 只操作 Electron 窗口/渲染层，不解析命令语义。Electron 45 打开 DevTools 后
 * CDP 仍可用，因此不 detach 调试器；DevTools 只做 UI 开关。
 */
export class ElectronWindow implements WindowDriver {
  private devtoolsOpen = false;

  constructor(private readonly deps: WindowDriverDeps) {}

  isOpen(): boolean {
    return !this.deps.win.isDestroyed();
  }

  focus(): void {
    if (this.deps.win.isDestroyed()) return;
    if (this.deps.win.isMinimized()) this.deps.win.restore();
    this.deps.win.show();
    this.deps.win.focus();
  }

  async resize(width: number, height: number): Promise<ResizeResult> {
    const cw = clampDimension(width);
    const ch = clampDimension(height);
    const clamped = cw !== width || ch !== height;
    const current = this.deps.win.getBounds();
    const content = this.deps.win.getContentBounds();
    const frameW = Math.max(0, current.width - content.width);
    const frameH = Math.max(0, current.height - content.height);
    const area = screen.getDisplayMatching(current).workArea;
    // 工作区按「窗口外框」计算，先扣掉边框再钳内容区，避免内容区把窗口顶出屏幕。
    const maxContentW = Math.max(WINDOW_CONTENT_MIN, area.width - frameW);
    const maxContentH = Math.max(WINDOW_CONTENT_MIN + WINDOW_TOOLBAR_HEIGHT, area.height - frameH);
    const wantW = cw;
    const wantH = ch + WINDOW_TOOLBAR_HEIGHT;
    const fw = Math.min(wantW, maxContentW);
    const fh = Math.min(wantH, maxContentH);
    const screenClamped = fw !== wantW || fh !== wantH;
    this.deps.win.setContentSize(fw, fh);
    this.clampIntoWorkArea(area);
    return {
      content: { w: fw, h: Math.max(fh - WINDOW_TOOLBAR_HEIGHT, WINDOW_CONTENT_MIN) },
      window: { w: fw, h: fh },
      clamped,
      screenClamped,
    };
  }

  /** 窗口超出工作区时回位（对齐 1.x 的 clamp_window_to_work_area）。 */
  private clampIntoWorkArea(area: Rectangle): void {
    const bounds = this.deps.win.getBounds();
    const maxX = area.x + Math.max(0, area.width - bounds.width);
    const maxY = area.y + Math.max(0, area.height - bounds.height);
    const x = Math.min(Math.max(bounds.x, area.x), maxX);
    const y = Math.min(Math.max(bounds.y, area.y), maxY);
    if (x !== bounds.x || y !== bounds.y) this.deps.win.setPosition(x, y);
  }

  async devtools(action: "open" | "close" | "toggle"): Promise<DevtoolsResult> {
    const contents = this.deps.activeContents();
    if (!contents || contents.isDestroyed()) throw new Error("page webview not ready");
    const actual = contents.isDevToolsOpened() || this.devtoolsOpen;
    const target =
      action === "toggle" ? (actual ? "close" : "open") : action;
    if (target === "open") {
      if (!actual) contents.openDevTools({ mode: "detach" });
      this.devtoolsOpen = true;
      return { open: true, supported: true };
    }
    if (actual) contents.closeDevTools();
    this.devtoolsOpen = false;
    // 不 detach 调试器；这里只做幂等兜底，防止平台实现把 CDP 断开后无法恢复。
    await this.deps.resumeCdp();
    return { open: false, supported: true };
  }

  async notice(message: string, type: string): Promise<void> {
    if (this.deps.win.isDestroyed()) throw new Error("window is closed");
    const payload: NoticePayload = { message, type };
    this.deps.win.webContents.send(NOTICE_CHANNEL, payload);
  }
}
