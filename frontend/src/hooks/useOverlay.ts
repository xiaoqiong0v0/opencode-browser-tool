// 覆盖层交互：Canvas 高亮/选区绘制 + 批注弹框 + 截图预览裁剪 + overlay-input 上报。
// 覆盖层 DOM 由 Overlay.tsx 渲染；#bt-overlay 的 active/data-mode 仍由 preload 管理。
import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import { btEmit, btInvoke, btListen } from "../api/bt.ts";
import type { AnnotationMark, HighlightRect } from "../lib/types.ts";
import { computeCroppedImageBase64, hitCornerHandle, resizeRectByHandle, toRgba, type Rect } from "../lib/overlay-math.ts";
import { useToast } from "./useToast.ts";

/** 覆盖层模式 */
export type OverlayMode = "none" | "annotate" | "shot";

/** 覆盖层交互可变的内部状态（全部走 ref，避免 window 监听闭包过期）。 */
interface OverlayState {
  mode: OverlayMode;
  selStart: { x: number; y: number } | null;
  sel: Rect | null;
  dragHandle: string | null;
  dragStart: { x: number; y: number } | null;
  dragOrig: Rect | null;
  cropSel: Rect | null;
  cropStart: { x: number; y: number } | null;
  cropTemp: Rect | null;
  cropDragHandle: string | null;
  cropDragStart: { x: number; y: number } | null;
  cropDragOrig: Rect | null;
  lastMove: number;
  marks: AnnotationMark[];
}

/** 鼠标 move 上报节流（ms） */
const MOVE_THROTTLE_MS = 80;
/** 主选区/裁剪选区的最小尺寸与手柄命中半径（px） */
const SEL_MIN_SIZE = 10;
const CROP_MIN_SIZE = 20;
const SEL_HANDLE_RADIUS = 10;
const CROP_HANDLE_RADIUS = 12;

export interface OverlayApi {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  maskRef: RefObject<HTMLDivElement | null>;
  notePopRef: RefObject<HTMLDivElement | null>;
  notePopTitleRef: RefObject<HTMLDivElement | null>;
  notePopInputRef: RefObject<HTMLTextAreaElement | null>;
  shotPreviewRef: RefObject<HTMLDivElement | null>;
  shotImgRef: RefObject<HTMLImageElement | null>;
  shotNoteRef: RefObject<HTMLTextAreaElement | null>;
  cropBoxRef: RefObject<HTMLDivElement | null>;
  cropWrapRef: RefObject<HTMLDivElement | null>;
  noteActions: {
    ok: () => void;
    send: () => void;
    cancel: () => void;
  };
  shotActions: {
    save: () => void;
    send: () => void;
    cancel: () => void;
    onBackdropClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  };
  cropHandlers: {
    onMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
    onMouseMove: (event: ReactMouseEvent<HTMLDivElement>) => void;
    onDoubleClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  };
}

function createInitialState(): OverlayState {
  return {
    mode: "none",
    selStart: null,
    sel: null,
    dragHandle: null,
    dragStart: null,
    dragOrig: null,
    cropSel: null,
    cropStart: null,
    cropTemp: null,
    cropDragHandle: null,
    cropDragStart: null,
    cropDragOrig: null,
    lastMove: 0,
    marks: [],
  };
}

/** 覆盖层 hook：返回各 DOM ref 与事件处理器。 */
export function useOverlay(): OverlayApi {
  const { notify } = useToast();
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const maskRef = useRef<HTMLDivElement>(null);
  const notePopRef = useRef<HTMLDivElement>(null);
  const notePopTitleRef = useRef<HTMLDivElement>(null);
  const notePopInputRef = useRef<HTMLTextAreaElement>(null);
  const shotPreviewRef = useRef<HTMLDivElement>(null);
  const shotImgRef = useRef<HTMLImageElement>(null);
  const shotNoteRef = useRef<HTMLTextAreaElement>(null);
  const cropBoxRef = useRef<HTMLDivElement>(null);
  const cropWrapRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef<OverlayState>(createInitialState());
  const st = stateRef.current;

  function emitOverlay(payload: Record<string, unknown>): void {
    void btEmit("overlay-input", payload);
  }
  function notePopVisible(): boolean {
    return notePopRef.current?.style.display === "block";
  }
  function shotPreviewVisible(): boolean {
    return shotPreviewRef.current?.classList.contains("show") === true;
  }
  function maskVisible(): boolean {
    return maskRef.current?.style.display === "block";
  }
  function showMask(): void {
    if (maskRef.current) maskRef.current.style.display = "block";
  }
  function hideMask(): void {
    if (maskRef.current) maskRef.current.style.display = "none";
  }
  function hideNotePopOnly(): void {
    if (notePopRef.current) notePopRef.current.style.display = "none";
  }
  function hideNotePopFull(): void {
    if (notePopInputRef.current) notePopInputRef.current.value = "";
    hideNotePopOnly();
    hideMask();
  }

  function resetMainSelection(): void {
    st.selStart = null;
    st.sel = null;
    st.dragHandle = null;
    st.dragStart = null;
    st.dragOrig = null;
  }

  function setMode(mode: OverlayMode): void {
    st.mode = mode;
    resetMainSelection();
    document.body.classList.toggle("annotate", mode === "annotate");
  }

  function drawHandles(ctx: CanvasRenderingContext2D, sel: Rect): void {
    const dpr = window.devicePixelRatio || 1;
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const corners: [number, number][] = [
      [sel.x, sel.y],
      [sel.x + sel.w, sel.y],
      [sel.x, sel.y + sel.h],
      [sel.x + sel.w, sel.y + sel.h],
    ];
    for (const [hx, hy] of corners) {
      ctx.fillStyle = "rgba(33,150,243,0.95)";
      ctx.fillRect(hx - 5, hy - 5, 10, 10);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(hx - 5, hy - 5, 10, 10);
    }
    ctx.restore();
  }

  /** 画截图选区框（框选实时反馈），传 null 清除；已确认选区额外画四角手柄。 */
  function drawSelection(x: number | null, y: number, w: number, h: number): void {
    const rects: HighlightRect[] = [];
    const marks: AnnotationMark[] = st.marks;
    if (st.sel) {
      rects.push({ x: st.sel.x, y: st.sel.y, w: st.sel.w, h: st.sel.h, color: 0x2196f3 });
      redraw(rects, marks);
      const ctx = canvasRef.current?.getContext("2d");
      if (ctx) drawHandles(ctx, st.sel);
      return;
    }
    if (x !== null) {
      rects.push({ x: Math.min(x, w), y: Math.min(y, h), w: Math.abs(w - x), h: Math.abs(h - y), color: 0x2196f3 });
    }
    redraw(rects, marks);
  }

  /** 重绘：清空 + 高亮矩形 + 批注编号标记。 */
  function redraw(rects: HighlightRect[], marks: AnnotationMark[]): void {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = window.innerWidth * dpr;
    canvas.height = window.innerHeight * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    for (const r of rects) {
      ctx.fillStyle = toRgba(r.color, 0.25);
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeStyle = toRgba(r.color, 0.9);
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
    }
    for (const m of marks) drawMark(ctx, m);
  }

  /** 画单个圆形编号徽章。 */
  function drawMark(ctx: CanvasRenderingContext2D, m: AnnotationMark): void {
    const cx = m.x + m.w / 2;
    const cy = m.y + m.h / 2;
    const r = 11;
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.45)";
    ctx.shadowBlur = 4;
    ctx.shadowOffsetY = 1;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = toRgba(m.color, 0.97);
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.strokeStyle = "rgba(255,255,255,0.92)";
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fillStyle = "#ffffff";
    ctx.font = "600 12px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(m.index), cx, cy + 0.5);
  }

  /** 在坐标处显示批注输入弹框（定位在点击位置右下方，避免超出视口）。 */
  function showNoteInput(x: number, y: number, selector: string): void {
    const pop = notePopRef.current;
    const input = notePopInputRef.current;
    if (notePopTitleRef.current) notePopTitleRef.current.textContent = `添加批注：${selector}`;
    if (input) input.value = "";
    if (pop) {
      pop.style.display = "block";
      showMask();
      const w = pop.offsetWidth;
      const h = pop.offsetHeight;
      let px = x + 16;
      let py = y + 16;
      if (px + w > window.innerWidth) px = Math.max(0, x - w - 16);
      if (py + h > window.innerHeight) py = Math.max(0, y - h - 16);
      pop.style.left = `${px}px`;
      pop.style.top = `${py}px`;
    }
    input?.focus();
  }

  function submitNote(mode: "submit" | "send"): void {
    const input = notePopInputRef.current;
    if (!input || !input.value.trim()) {
      notifyRef.current("请输入批注说明", "bad");
      return;
    }
    const text = input.value;
    emitOverlay({ type: mode === "send" ? "note-send" : "note-submit", text });
    if (mode === "send") input.value = "";
    hideNotePopFull();
  }

  function cancelNote(): void {
    emitOverlay({ type: "note-cancel" });
    hideNotePopFull();
  }

  /** 绘制裁剪选区框；sel=null 表示选中整图，框覆盖整个图片显示区域。 */
  function renderCropBox(sel: Rect | null): void {
    const box = cropBoxRef.current;
    if (!box) return;
    box.classList.add("crop-active");
    const img = shotImgRef.current;
    const l = sel ? sel.x : 0;
    const t = sel ? sel.y : 0;
    const w = sel ? sel.w : (img?.offsetWidth ?? 0);
    const h = sel ? sel.h : (img?.offsetHeight ?? 0);
    box.style.left = `${l}px`;
    box.style.top = `${t}px`;
    box.style.width = `${w}px`;
    box.style.height = `${h}px`;
  }

  /** 选中整图（默认态/双击恢复）：cropSel=null 表示整图，同时移除拖拽状态。 */
  function selectFullImage(): void {
    st.cropSel = null;
    st.cropStart = null;
    st.cropTemp = null;
    st.cropDragHandle = null;
    st.cropDragStart = null;
    st.cropDragOrig = null;
    renderCropBox(null);
  }

  /** 显示截图预览（全屏 + 底部工具栏），默认选中整图。 */
  function showShotPreview(dataUrl: string): void {
    const box = shotPreviewRef.current;
    const img = shotImgRef.current;
    if (!box || !img) return;
    img.onload = () => selectFullImage();
    img.src = dataUrl;
    selectFullImage();
    if (shotNoteRef.current) shotNoteRef.current.value = "";
    st.sel = null;
    st.dragHandle = null;
    st.dragStart = null;
    st.dragOrig = null;
    box.classList.add("show");
  }

  function hideShotPreview(): void {
    shotPreviewRef.current?.classList.remove("show");
  }

  function computeCrop(): string | null {
    return computeCroppedImageBase64(shotImgRef.current, st.cropSel);
  }

  function submitShot(mode: "save" | "send"): void {
    const input = shotNoteRef.current;
    if (!input || !input.value.trim()) {
      notifyRef.current("请输入截图说明", "bad");
      return;
    }
    emitOverlay({ type: mode === "send" ? "shot-send" : "shot-save", note: input.value, image: computeCrop() });
    input.value = "";
  }

  function cancelShot(): void {
    emitOverlay({ type: "shot-cancel" });
  }

  /** 点击预览遮罩（非内容/工具条）：有说明文字保存，无则取消，并清空说明。 */
  function onPreviewBackdropClick(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.target !== event.currentTarget) return;
    const input = shotNoteRef.current;
    if (input && input.value.trim()) {
      emitOverlay({ type: "shot-save", note: input.value, image: computeCrop() });
    } else {
      emitOverlay({ type: "shot-cancel" });
    }
    if (input) input.value = "";
  }

  /** 视口坐标 → 图片显示坐标（图片左上角为原点）。 */
  function cropPoint(event: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = cropWrapRef.current?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  }

  function onCropMouseDown(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.button !== 0 || !shotPreviewVisible()) return;
    event.preventDefault();
    const p = cropPoint(event);
    if (st.cropSel) {
      const handle = hitCornerHandle(st.cropSel, p.x, p.y, CROP_HANDLE_RADIUS);
      if (handle) {
        st.cropDragHandle = handle;
        st.cropDragStart = p;
        st.cropDragOrig = { ...st.cropSel };
        return;
      }
      const inside =
        p.x >= st.cropSel.x &&
        p.x <= st.cropSel.x + st.cropSel.w &&
        p.y >= st.cropSel.y &&
        p.y <= st.cropSel.y + st.cropSel.h;
      if (inside) return;
      st.cropSel = null;
    }
    st.cropStart = p;
    st.cropTemp = null;
  }

  function onCropMouseMove(event: ReactMouseEvent<HTMLDivElement>): void {
    if (!shotPreviewVisible()) return;
    const p = cropPoint(event);
    if (st.cropDragHandle && st.cropDragStart && st.cropDragOrig) {
      st.cropSel = resizeRectByHandle(
        st.cropDragOrig,
        st.cropDragHandle,
        p.x - st.cropDragStart.x,
        p.y - st.cropDragStart.y,
        CROP_MIN_SIZE,
        true,
      );
      renderCropBox(st.cropSel);
      return;
    }
    if (st.cropStart) {
      const sx = Math.min(st.cropStart.x, p.x);
      const sy = Math.min(st.cropStart.y, p.y);
      st.cropTemp = { x: sx, y: sy, w: Math.abs(p.x - st.cropStart.x), h: Math.abs(p.y - st.cropStart.y) };
      renderCropBox(st.cropTemp);
    }
  }

  function finishCropDrag(): void {
    if (!shotPreviewVisible()) return;
    if (st.cropTemp && st.cropTemp.w >= CROP_MIN_SIZE && st.cropTemp.h >= CROP_MIN_SIZE) {
      st.cropSel = st.cropTemp;
    }
    st.cropTemp = null;
    st.cropStart = null;
    st.cropDragHandle = null;
    st.cropDragStart = null;
    st.cropDragOrig = null;
    renderCropBox(st.cropSel);
  }

  function onCropDoubleClick(event: ReactMouseEvent<HTMLDivElement>): void {
    if (!shotPreviewVisible()) return;
    event.preventDefault();
    selectFullImage();
  }

  // ---- window 级事件（挂载一次；全部读写 ref，避免闭包过期） ----
  useEffect(() => {
    const handleMouseMove = (event: MouseEvent) => {
      if (st.mode === "shot") {
        if (shotPreviewVisible()) return;
        if (st.dragHandle && st.dragStart && st.dragOrig) {
          st.sel = resizeRectByHandle(
            st.dragOrig,
            st.dragHandle,
            event.clientX - st.dragStart.x,
            event.clientY - st.dragStart.y,
            SEL_MIN_SIZE,
            false,
          );
          drawSelection(null, 0, 0, 0);
          return;
        }
        if (st.selStart) drawSelection(st.selStart.x, st.selStart.y, event.clientX, event.clientY);
        else drawSelection(null, 0, 0, 0);
        return;
      }
      if (st.mode !== "annotate" || notePopVisible()) return;
      const now = performance.now();
      if (now - st.lastMove < MOVE_THROTTLE_MS) return;
      st.lastMove = now;
      emitOverlay({ type: "move", x: event.clientX, y: event.clientY });
    };

    const handleMouseDown = (event: MouseEvent) => {
      if (st.mode !== "shot" || shotPreviewVisible()) return;
      if (st.sel) {
        const handle = hitCornerHandle(st.sel, event.clientX, event.clientY, SEL_HANDLE_RADIUS);
        if (handle) {
          st.dragHandle = handle;
          st.dragStart = { x: event.clientX, y: event.clientY };
          st.dragOrig = { ...st.sel };
          event.preventDefault();
          return;
        }
        const outside =
          event.clientX < st.sel.x ||
          event.clientX > st.sel.x + st.sel.w ||
          event.clientY < st.sel.y ||
          event.clientY > st.sel.y + st.sel.h;
        if (outside) {
          st.sel = null;
          drawSelection(null, 0, 0, 0);
        }
      }
      st.selStart = { x: event.clientX, y: event.clientY };
      event.preventDefault();
    };

    const handleMouseUp = (event: MouseEvent) => {
      if (st.mode !== "shot" || shotPreviewVisible()) return;
      if (st.dragHandle) {
        st.dragHandle = null;
        st.dragStart = null;
        st.dragOrig = null;
        return;
      }
      if (!st.selStart) return;
      const sx = Math.min(st.selStart.x, event.clientX);
      const sy = Math.min(st.selStart.y, event.clientY);
      const w = Math.abs(event.clientX - st.selStart.x);
      const h = Math.abs(event.clientY - st.selStart.y);
      st.selStart = null;
      if (w >= 5 && h >= 5) st.sel = { x: sx, y: sy, w, h };
      drawSelection(null, 0, 0, 0);
    };

    const handleClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target && typeof target.closest === "function" && target.closest("#note-pop, #shot-preview")) return;
      if (notePopVisible()) {
        const pop = notePopRef.current;
        if (pop && event.target instanceof Node && pop.contains(event.target)) return;
        const input = notePopInputRef.current;
        if (input && input.value.trim()) emitOverlay({ type: "note-submit", text: input.value });
        else emitOverlay({ type: "note-cancel" });
        hideNotePopFull();
        return;
      }
      if (maskVisible()) {
        emitOverlay({ type: "mask-click", x: event.clientX, y: event.clientY });
        return;
      }
      if (st.mode === "annotate") emitOverlay({ type: "click", x: event.clientX, y: event.clientY });
    };

    const handleDoubleClick = (event: MouseEvent) => {
      if (st.mode !== "shot" || shotPreviewVisible()) return;
      if (st.sel) {
        emitOverlay({ type: "shot-select", x: st.sel.x, y: st.sel.y, w: st.sel.w, h: st.sel.h });
        st.sel = null;
        drawSelection(null, 0, 0, 0);
      } else {
        emitOverlay({ type: "shot-full", w: window.innerWidth, h: window.innerHeight });
      }
      event.preventDefault();
    };

    const handleContextMenu = (event: MouseEvent) => {
      if (st.mode === "none" && !maskVisible() && !notePopVisible()) return;
      event.preventDefault();
      emitOverlay({ type: "right", x: event.clientX, y: event.clientY });
    };

    const handleResize = () => redraw([], []);
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("mouseup", handleMouseUp);
    window.addEventListener("mouseup", finishCropDrag);
    window.addEventListener("mouseleave", finishCropDrag);
    window.addEventListener("click", handleClick);
    window.addEventListener("dblclick", handleDoubleClick);
    window.addEventListener("contextmenu", handleContextMenu);
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("mouseup", handleMouseUp);
      window.removeEventListener("mouseup", finishCropDrag);
      window.removeEventListener("mouseleave", finishCropDrag);
      window.removeEventListener("click", handleClick);
      window.removeEventListener("dblclick", handleDoubleClick);
      window.removeEventListener("contextmenu", handleContextMenu);
      window.removeEventListener("resize", handleResize);
    };
    // 事件处理器只依赖 ref / 模块级函数，挂载一次即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- preload 事件桥：模式 / 高亮 / 批注弹框 / 截图预览 / 遮罩 ----
  useEffect(() => {
    let disposed = false;
    const offs: Array<() => void> = [];
    const track = (off: () => void) => {
      if (disposed) off();
      else offs.push(off);
    };
    void (async () => {
      try {
        track(await btListen<OverlayMode>("overlay-mode", (e) => setMode(e.payload)));
        track(
          await btListen<{ rects: HighlightRect[]; marks: AnnotationMark[] }>("overlay-redraw", (e) => {
            const rects = Array.isArray(e.payload?.rects) ? e.payload.rects : [];
            const marks = Array.isArray(e.payload?.marks) ? e.payload.marks : [];
            st.marks = marks;
            redraw(rects, marks);
          }),
        );
        track(
          await btListen<{ x: number; y: number; selector: string }>("overlay-note-input", (e) => {
            showNoteInput(Number(e.payload?.x) || 0, Number(e.payload?.y) || 0, String(e.payload?.selector ?? ""));
          }),
        );
        track(
          await btListen<{ dataUrl: string }>("overlay-shot-preview", (e) => {
            showShotPreview(String(e.payload?.dataUrl ?? ""));
          }),
        );
        track(await btListen("overlay-shot-preview-hide", () => hideShotPreview()));
        track(await btListen("overlay-note-pop-hide", () => hideNotePopFull()));
        track(
          await btListen<{ show: boolean }>("overlay-mask", (e) => {
            if (e.payload?.show) showMask();
            else hideMask();
          }),
        );
      } catch {
        // 事件通道不可用时忽略
      }
      // 兜底：若模式事件早于订阅（监听注册前的 push），按当前面板模式补一次
      if (!disposed && st.mode === "none") {
        try {
          const state = await btInvoke<{ annotate?: boolean; shot?: boolean }>("panel_mode");
          if (st.mode === "none" && state?.annotate) setMode("annotate");
          else if (st.mode === "none" && state?.shot) setMode("shot");
        } catch {
          // 服务未就绪时忽略
        }
      }
    })();
    return () => {
      disposed = true;
      for (const off of offs) off();
      document.body.classList.remove("annotate");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    canvasRef,
    maskRef,
    notePopRef,
    notePopTitleRef,
    notePopInputRef,
    shotPreviewRef,
    shotImgRef,
    shotNoteRef,
    cropBoxRef,
    cropWrapRef,
    noteActions: {
      ok: () => submitNote("submit"),
      send: () => submitNote("send"),
      cancel: cancelNote,
    },
    shotActions: {
      save: () => submitShot("save"),
      send: () => submitShot("send"),
      cancel: cancelShot,
      onBackdropClick: onPreviewBackdropClick,
    },
    cropHandlers: {
      onMouseDown: onCropMouseDown,
      onMouseMove: onCropMouseMove,
      onDoubleClick: onCropDoubleClick,
    },
  };
}
