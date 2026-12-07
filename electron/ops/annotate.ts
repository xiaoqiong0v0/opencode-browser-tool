import type {
  AnnotateViewState,
  AnnotationRect,
  Driver,
  ElementHit,
  Json,
} from "../shared/types.js";
import type { AnnotationRecordStore, WireAnnotationRecord } from "./records.js";

export type OverlayMode = "none" | "annotate" | "shot";

export interface AnnotateStoreOptions {
  driver: Driver;
  records: AnnotationRecordStore;
}

export interface CaptureOptions {
  /** 视口坐标裁剪；缺省截整视口。 */
  rect?: AnnotationRect;
  note?: string;
}

export interface AnnotateStore {
  /** 当前模式与面板开关（面板/覆盖层视图真源）。 */
  state(): AnnotateViewState;
  /** 切换批注模式；打开时互斥关闭截图模式并收起面板。 */
  toggleAnnotate(): boolean;
  /** 切换截图模式；打开时互斥关闭批注模式。 */
  toggleShot(): boolean;
  /** 直接设置覆盖层模式（none/annotate/shot）。 */
  setMode(mode: OverlayMode): AnnotateViewState;
  setPanelOpen(open: boolean): AnnotateViewState;
  /** 覆盖层命中测试：一次性 `elementFromPoint` 求值，不做常驻注入。 */
  hitTest(point: { x: number; y: number }, timeoutMs?: number): Promise<ElementHit | null>;
  /** 截图记录：截当前视口或指定区域，PNG base64 只存内存。 */
  capture(options?: CaptureOptions, timeoutMs?: number): Promise<WireAnnotationRecord>;
  /** 覆盖层事件：move/click/note-submit/cancel/right/shot-*。 */
  notify(body: Record<string, unknown>, timeoutMs?: number): Promise<Json>;
  /** 面板命令：toggle-annotate / toggle-shot / shot-now / send-all / open / close / toggle / show-downloads。 */
  command(cmd: string, timeoutMs?: number): Promise<Json>;
  /** 退出全部模式并收起面板（关窗/会话关闭时清理）。 */
  reset(): void;
}

interface EvaluateHit {
  selector?: unknown;
  rect?: unknown;
  tag?: unknown;
}

const HIT_SCRIPT = (x: number, y: number): string => `(() => {
  const el = document.elementFromPoint(${x}, ${y});
  if (!el || el === document.documentElement || el === document.body) return null;
  const escape = (value) => value.replace(/([^a-zA-Z0-9_-])/g, "\\\\$1");
  const build = (node) => {
    const parts = [];
    let current = node;
    while (current && current.nodeType === 1 && current !== document.documentElement) {
      let part = current.tagName.toLowerCase();
      if (current.id) {
        part += "#" + escape(current.id);
        parts.unshift(part);
        break;
      }
      const classes = Array.from(current.classList).slice(0, 2).map(escape);
      if (classes.length > 0) part += "." + classes.join(".");
      const parent = current.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children);
        const sameTag = siblings.filter((child) => child.tagName === current.tagName);
        if (sameTag.length > 1) part += ":nth-child(" + (siblings.indexOf(current) + 1) + ")";
      }
      parts.unshift(part);
      current = parent;
    }
    return parts.join(" > ");
  };
  const rect = el.getBoundingClientRect();
  return {
    selector: build(el),
    rect: [rect.x, rect.y, rect.width, rect.height],
    tag: el.tagName.toLowerCase(),
  };
})()`;

function parseRect(value: unknown): AnnotationRect | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const numbers = value.map((item) => Number(item));
  if (numbers.some((item) => !Number.isFinite(item))) return null;
  return [numbers[0], numbers[1], numbers[2], numbers[3]];
}

function activeUrl(driver: Driver): string {
  const active = driver.tabs.list().find((tab) => tab.active);
  return active?.url ?? "";
}

function widthHeight(rect: AnnotationRect): { x: number; y: number; width: number; height: number } {
  return { x: rect[0], y: rect[1], width: rect[2], height: rect[3] };
}

function isElementHit(value: unknown): value is ElementHit {
  const raw = value as EvaluateHit | null;
  return !!raw && typeof raw.selector === "string" && parseRect(raw.rect) !== null;
}

/**
 * 批注/截图 Ops：模式状态机 + 元素命中 + 截图记录。
 *
 * 不依赖 Electron / CDP 命令名；页面命中通过 Driver 的 `evaluate` 一次性求值，
 * 不安装常驻脚本（R8 零注入）。记录写入统一走 `records` 仓。
 */
export function createAnnotateStore(options: AnnotateStoreOptions): AnnotateStore {
  const { driver, records } = options;
  let annotateMode = false;
  let shotMode = false;
  let panelOpen = false;

  function state(): AnnotateViewState {
    return { annotate: annotateMode, shot: shotMode, panel_open: panelOpen };
  }

  function setMode(mode: OverlayMode): AnnotateViewState {
    annotateMode = mode === "annotate";
    shotMode = mode === "shot";
    if (mode !== "none") panelOpen = false;
    return state();
  }

  async function hitTest(
    point: { x: number; y: number },
    timeoutMs = 5000,
  ): Promise<ElementHit | null> {
    const x = Number(point.x);
    const y = Number(point.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("x/y must be finite numbers");
    const result = await driver.target().evaluate(HIT_SCRIPT(x, y), {
      awaitPromise: true,
      returnByValue: true,
      timeoutMs,
    });
    if (result === null) return null;
    if (!isElementHit(result)) return null;
    const rect = parseRect((result as unknown as EvaluateHit).rect);
    if (!rect) return null;
    return {
      selector: result.selector,
      rect,
      ...(typeof result.tag === "string" ? { tag: result.tag } : {}),
    };
  }

  async function capture(
    captureOptions: CaptureOptions = {},
    timeoutMs = 15_000,
  ): Promise<WireAnnotationRecord> {
    const clip = captureOptions.rect ? widthHeight(captureOptions.rect) : undefined;
    let beyondViewport = false;
    if (captureOptions.rect) {
      const viewport = await driver.target().viewport.info();
      const [rx, ry, rw, rh] = captureOptions.rect;
      beyondViewport =
        rx < 0 || ry < 0 || rx + rw > viewport.width || ry + rh > viewport.height;
    }
    const bytes = await driver.target().screenshot({
      ...(clip ? { clip } : {}),
      ...(captureOptions.rect ? { beyondViewport } : {}),
      timeoutMs,
    });
    const base64 = Buffer.from(bytes).toString("base64");
    const { record } = records.push({
      type: "screenshot",
      url: activeUrl(driver),
      selector: "",
      rect: captureOptions.rect ?? [0, 0, 0, 0],
      note: captureOptions.note ?? "",
      image: base64,
    });
    return {
      index: record.index,
      type: record.type,
      url: record.url,
      selector: record.selector,
      rect: record.rect,
      note: record.note,
      sent: record.sent,
      hasImage: true,
      image: base64,
    };
  }

  function pushAnnotate(hit: ElementHit, note: string): WireAnnotationRecord {
    const { record } = records.push({
      type: "annotate",
      url: activeUrl(driver),
      selector: hit.selector,
      rect: hit.rect,
      note,
    });
    return {
      index: record.index,
      type: record.type,
      url: record.url,
      selector: record.selector,
      rect: record.rect,
      note: record.note,
      sent: record.sent,
      hasImage: false,
    };
  }

  async function notify(body: Record<string, unknown>, timeoutMs = 5000): Promise<Json> {
    const type = typeof body.type === "string" ? body.type : "";
    // 兼容 1.x 覆盖层字段：note 优先，其次 text。
    const note =
      typeof body.note === "string" ? body.note : typeof body.text === "string" ? body.text : "";
    // 裁剪后的图片（覆盖层预览里框选的结果）；null/缺省表示整图，不覆盖已存图。
    const image = typeof body.image === "string" && body.image.length > 0 ? body.image : null;
    const x = Number(body.x);
    const y = Number(body.y);
    /** 写回截图记录：备注 + 可选裁剪图；记录不存在时如实报错。 */
    const saveScreenshot = (index: number): void => {
      records.setNote(index, note);
      if (image) records.setImage(index, image);
    };
    const latestUnsent = (kind: "annotate" | "screenshot"): number | null => {
      const list = records
        .unsent({ includeImages: false })
        .filter((record) => record.type === kind);
      return list.length > 0 ? list[list.length - 1].index : null;
    };

    switch (type) {
      case "move": {
        const hit = await hitTest({ x, y }, timeoutMs);
        return { hit } as unknown as Json;
      }
      case "click": {
        const hit = await hitTest({ x, y }, timeoutMs);
        if (!hit) return { hit: null, record: null };
        const record = pushAnnotate(hit, note);
        return { hit, record } as unknown as Json;
      }
      case "note-submit": {
        const rawIndex = Number(body.index);
        const index = Number.isInteger(rawIndex) ? rawIndex : latestUnsent("annotate");
        if (index !== null) records.setNote(index, note);
        return { updated: index !== null, index } as unknown as Json;
      }
      case "note-cancel":
        return { canceled: true };
      case "cancel":
      case "right": {
        setMode("none");
        return { state: state() } as unknown as Json;
      }
      case "mask-click": {
        panelOpen = false;
        return { state: state() } as unknown as Json;
      }
      case "shot-full":
      case "shot-now": {
        const record = await capture({ note }, Math.max(timeoutMs, 15_000));
        return { record } as unknown as Json;
      }
      case "shot-select": {
        const rect = parseRect([body.x, body.y, body.w, body.h]);
        if (!rect) throw new Error("shot-select requires finite x/y/w/h");
        const record = await capture({ rect, note }, Math.max(timeoutMs, 15_000));
        return { record } as unknown as Json;
      }
      case "shot-cancel":
        return { canceled: true };
      case "shot-save": {
        const rawIndex = Number(body.index);
        const index = Number.isInteger(rawIndex) ? rawIndex : latestUnsent("screenshot");
        if (index !== null) saveScreenshot(index);
        return { updated: index !== null, index, imageUpdated: index !== null && image !== null } as unknown as Json;
      }
      case "note-send":
      case "shot-send": {
        const rawIndex = Number(body.index);
        const isShot = type === "shot-send";
        const index = Number.isInteger(rawIndex) ? rawIndex : latestUnsent(isShot ? "screenshot" : "annotate");
        if (index !== null) {
          if (isShot) saveScreenshot(index);
          else if (note) records.setNote(index, note);
        }
        const sent = records.send();
        return { sent: sent.count } as unknown as Json;
      }
      default:
        throw new Error(`unknown overlay event: ${type || "(empty)"}`);
    }
  }

  async function command(cmd: string, timeoutMs = 5000): Promise<Json> {
    switch (cmd) {
      case "toggle-annotate":
        return { annotate: toggleAnnotate() };
      case "toggle-shot":
        return { shot: toggleShot() };
      case "shot-now": {
        const record = await capture({}, Math.max(timeoutMs, 15_000));
        return { captured: true, record } as unknown as Json;
      }
      case "send-all": {
        const sent = records.send();
        return { sent: sent.count } as unknown as Json;
      }
      case "open":
        setPanelOpen(true);
        return state() as unknown as Json;
      case "close":
        setPanelOpen(false);
        return state() as unknown as Json;
      case "toggle":
        setPanelOpen(!panelOpen);
        return state() as unknown as Json;
      case "show-downloads":
        setPanelOpen(true);
        return state() as unknown as Json;
      default:
        throw new Error(`unknown panel command: ${cmd || "(empty)"}`);
    }
  }

  function toggleAnnotate(): boolean {
    annotateMode = !annotateMode;
    if (annotateMode) {
      shotMode = false;
      panelOpen = false;
    }
    return annotateMode;
  }

  function toggleShot(): boolean {
    shotMode = !shotMode;
    if (shotMode) {
      annotateMode = false;
      panelOpen = false;
    }
    return shotMode;
  }

  function setPanelOpen(open: boolean): AnnotateViewState {
    panelOpen = open;
    return state();
  }

  return {
    state,
    toggleAnnotate,
    toggleShot,
    setMode,
    setPanelOpen,
    hitTest,
    capture,
    notify,
    command,
    reset(): void {
      annotateMode = false;
      shotMode = false;
      panelOpen = false;
    },
  };
}
