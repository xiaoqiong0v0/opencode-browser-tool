// 覆盖层纯几何/绘制辅助：选区手柄命中、手柄拖拽缩放、裁剪图生成、颜色换算。
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 颜色 u32（0xRRGGBB）→ rgba 字符串。 */
export function toRgba(color: number, alpha: number): string {
  const r = (color >> 16) & 0xff;
  const g = (color >> 8) & 0xff;
  const b = color & 0xff;
  return `rgba(${r},${g},${b},${alpha})`;
}

/** 命中选区四角手柄（nw/ne/sw/se），未命中返回 null。 */
export function hitCornerHandle(sel: Rect | null, x: number, y: number, radius: number): string | null {
  if (!sel) return null;
  const corners: [string, number, number][] = [
    ["nw", sel.x, sel.y],
    ["ne", sel.x + sel.w, sel.y],
    ["sw", sel.x, sel.y + sel.h],
    ["se", sel.x + sel.w, sel.y + sel.h],
  ];
  for (const [name, hx, hy] of corners) {
    if (Math.abs(x - hx) <= radius && Math.abs(y - hy) <= radius) return name;
  }
  return null;
}

/**
 * 按手柄拖拽偏移更新矩形（保持最小尺寸）。
 *
 * @param orig        拖拽前矩形
 * @param handle      手柄方向（nw/ne/sw/se）
 * @param dx          水平位移
 * @param dy          垂直位移
 * @param minSize     最小宽高
 * @param clampOrigin 是否把左/上边钳制在 0（预览裁剪用 true，主选区 false）
 */
export function resizeRectByHandle(
  orig: Rect,
  handle: string,
  dx: number,
  dy: number,
  minSize: number,
  clampOrigin: boolean,
): Rect {
  let { x, y, w, h } = orig;
  if (handle.includes("w")) {
    const raw = Math.min(orig.x + dx, orig.x + orig.w - minSize);
    x = clampOrigin ? Math.max(0, raw) : raw;
    w = orig.w + (orig.x - x);
  }
  if (handle.includes("e")) {
    w = Math.max(minSize, orig.w + dx);
  }
  if (handle.includes("n")) {
    const raw = Math.min(orig.y + dy, orig.y + orig.h - minSize);
    y = clampOrigin ? Math.max(0, raw) : raw;
    h = orig.h + (orig.y - y);
  }
  if (handle.includes("s")) {
    h = Math.max(minSize, orig.h + dy);
  }
  return { x, y, w, h };
}

/**
 * 计算裁剪选区对应的图片 base64；无选区返回 null（表示保存整图）。
 *
 * @param img 截屏预览 `<img>`（需已加载自然尺寸）
 * @param sel 以图片显示尺寸为坐标的裁剪选区
 */
export function computeCroppedImageBase64(img: HTMLImageElement | null, sel: Rect | null): string | null {
  if (!sel || !img || !img.complete || img.naturalWidth === 0) return null;
  const bw = img.offsetWidth;
  const bh = img.offsetHeight;
  if (bw <= 0 || bh <= 0) return null;
  const nw = img.naturalWidth;
  const nh = img.naturalHeight;
  const cx = Math.max(0, Math.min(sel.x, bw));
  const cy = Math.max(0, Math.min(sel.y, bh));
  const cw = Math.max(1, Math.min(sel.w, bw - cx));
  const ch = Math.max(1, Math.min(sel.h, bh - cy));
  const kx = nw / bw;
  const ky = nh / bh;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(cw * kx));
  canvas.height = Math.max(1, Math.round(ch * ky));
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, cx * kx, cy * ky, cw * kx, ch * ky, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/png").replace("data:image/png;base64,", "");
}
