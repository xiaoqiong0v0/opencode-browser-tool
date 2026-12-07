/**
 * 宿主页 ↔ 页面（`#guest` 内的 webview）坐标系换算。
 *
 * 宿主页的工具栏占据顶部若干像素（`#guest` 有非零 top/left），而覆盖层是
 * `position:fixed` 覆盖整个宿主窗口。因此：
 * - 宿主鼠标坐标 → 页面坐标：减去 `#guest` 的 `getBoundingClientRect()` 偏移；
 * - 页面返回的矩形 → 宿主 fixed 坐标：加回同一偏移。
 *
 * 偏移量一律运行时取（不写死工具栏高度），面板/布局变化后仍正确。
 * 纯函数、无 DOM 依赖，便于单测。
 */

export interface GuestOffset {
  left: number;
  top: number;
}

export interface HostPoint {
  x: number;
  y: number;
}

/** 页面矩形：视口 CSS 像素 `[x, y, w, h]`（与 AnnotationRect 同口径）。 */
export type PageRect = [number, number, number, number];

export interface HostRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 宿主窗口坐标 → 页面视口坐标。 */
export function hostPointToPage(point: HostPoint, offset: GuestOffset): HostPoint {
  return { x: point.x - offset.left, y: point.y - offset.top };
}

/** 页面视口坐标 → 宿主窗口坐标。 */
export function pagePointToHost(point: HostPoint, offset: GuestOffset): HostPoint {
  return { x: point.x + offset.left, y: point.y + offset.top };
}

/** 页面矩形 → 宿主 fixed 定位矩形（供覆盖层高亮/选区绘制）。 */
export function pageRectToHost(rect: PageRect, offset: GuestOffset): HostRect {
  return { left: rect[0] + offset.left, top: rect[1] + offset.top, width: rect[2], height: rect[3] };
}
