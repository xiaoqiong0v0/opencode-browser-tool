import type { Driver, Json, Point, Rect } from "../shared/types.js";

export interface VisibleCenter {
  exists: boolean;
  visible: boolean;
  center?: Point;
  /** 元素与视口/滚动祖先的交集（用于命中与点击）。 */
  rect?: Rect;
  /** 元素自身完整矩形（用于元素截图，可能超出视口）。 */
  fullRect?: Rect;
  reason?: string;
}

/** 在某个文档里执行脚本的最小抽象（主文档或子 frame）。 */
export type EvaluateFn = (script: string, timeoutMs: number, signal?: AbortSignal) => Promise<Json>;

/** 主文档求值。 */
export function mainEvaluator(driver: Driver): EvaluateFn {
  return (script, timeoutMs, signal) => driver.target().evaluate(script, { timeoutMs, signal });
}

/** 可见中心脚本：元素矩形 ∩ 所有可滚动祖先矩形 ∩ 视口，取交集中心。 */
export function centerExpression(selector: string): string {
  const selectorLiteral = JSON.stringify(selector);
  return `(() => {
    const selector = ${selectorLiteral};
    let el;
    try { el = document.querySelector(selector); } catch (error) {
      return { exists: false, visible: false, reason: "invalid selector" };
    }
    if (!el) return { exists: false, visible: false, reason: "element not found" };
    const rectOf = (r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height });
    const elRect = el.getBoundingClientRect();
    const rect = rectOf(elRect);
    const fullRect = { x: elRect.x, y: elRect.y, width: elRect.width, height: elRect.height };
    if (elRect.width <= 0 || elRect.height <= 0) {
      return { exists: true, visible: false, reason: "element has zero size", rect: fullRect, fullRect };
    }
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return { exists: true, visible: false, reason: "element is hidden", rect: fullRect, fullRect };
    }
    let left = elRect.left;
    let top = elRect.top;
    let right = elRect.right;
    let bottom = elRect.bottom;
    let node = el.parentElement;
    while (node) {
      const cs = getComputedStyle(node);
      const overflow = cs.overflow + " " + cs.overflowX + " " + cs.overflowY;
      if (/(auto|scroll|hidden|clip|overlay)/.test(overflow)) {
        const pr = node.getBoundingClientRect();
        const nl = Math.max(left, pr.left);
        const nt = Math.max(top, pr.top);
        const nr = Math.min(right, pr.right);
        const nb = Math.min(bottom, pr.bottom);
        if (nr <= nl || nb <= nt) {
          return { exists: true, visible: false, reason: "element is clipped by ancestor", rect: fullRect, fullRect };
        }
        left = nl; top = nt; right = nr; bottom = nb;
      }
      node = node.parentElement;
    }
    const vl = Math.max(left, 0);
    const vt = Math.max(top, 0);
    const vr = Math.min(right, window.innerWidth);
    const vb = Math.min(bottom, window.innerHeight);
    if (vr <= vl || vb <= vt) {
      return { exists: true, visible: false, reason: "element is outside viewport", rect: fullRect, fullRect };
    }
    return {
      exists: true,
      visible: true,
      center: { x: (vl + vr) / 2, y: (vt + vb) / 2 },
      rect: { x: vl, y: vt, width: vr - vl, height: vb - vt },
      fullRect,
    };
  })()`;
}

/** 只滚动一次到元素；是否已稳定由调用方轮询判断，禁止连续 scrollIntoView 互相覆盖。 */
export function scrollExpression(selector: string): string {
  const selectorLiteral = JSON.stringify(selector);
  return `(() => {
    const selector = ${selectorLiteral};
    let el;
    try { el = document.querySelector(selector); } catch (error) { return false; }
    if (!el) return false;
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    return true;
  })()`;
}

function parseRect(raw: unknown): Rect | undefined {
  const rect = raw as Record<string, unknown> | undefined;
  if (
    rect &&
    typeof rect.x === "number" &&
    typeof rect.y === "number" &&
    typeof rect.width === "number" &&
    typeof rect.height === "number"
  ) {
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }
  return undefined;
}

/** 把页面返回的几何对象归一为 `VisibleCenter`。 */
export function asVisibleCenter(value: Json): VisibleCenter {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { exists: false, visible: false, reason: "geometry query returned an unexpected value" };
  }
  const record = value as Record<string, unknown>;
  const center = record.center as Record<string, unknown> | undefined;
  return {
    exists: record.exists === true,
    visible: record.visible === true,
    center:
      center && typeof center.x === "number" && typeof center.y === "number"
        ? { x: center.x, y: center.y }
        : undefined,
    rect: parseRect(record.rect),
    fullRect: parseRect(record.fullRect),
    reason: typeof record.reason === "string" ? record.reason : undefined,
  };
}

/** 查询元素可见中心；不滚动。 */
export async function queryVisibleCenterWith(
  evaluate: EvaluateFn,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<VisibleCenter> {
  const value = await evaluate(centerExpression(selector), timeoutMs, signal);
  return asVisibleCenter(value);
}

/**
 * 取元素可见中心且**不自动滚动**（drag/touch 用，避免源/目标互相滚走）。
 * 错误口径与 1.x `center_script` 一致：`not found (<selector>)` / `center not visible (<selector>)`。
 */
export async function requireVisibleCenterNoScrollWith(
  evaluate: EvaluateFn,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Point> {
  if (!selector || !selector.trim()) throw new Error("selector is required");
  const result = await queryVisibleCenterWith(evaluate, selector, timeoutMs, signal);
  if (!result.exists) throw new Error(`not found (${selector})`);
  if (!result.visible || !result.center) {
    throw new Error(`center not visible (${selector})${result.reason ? `: ${result.reason}` : ""}`);
  }
  return result.center;
}

async function waitForStableCenter(
  evaluate: EvaluateFn,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<VisibleCenter> {
  const deadline = Date.now() + Math.min(600, timeoutMs);
  let previous: VisibleCenter | null = null;
  let last = await queryVisibleCenterWith(evaluate, selector, timeoutMs, signal);
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error(`canceled while waiting for ${selector}`);
    if (last.visible) {
      if (previous && previous.rect && last.rect && sameRect(previous.rect, last.rect)) return last;
      previous = last;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    last = await queryVisibleCenterWith(evaluate, selector, timeoutMs, signal);
  }
  return last;
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * 取元素可见中心。元素不存在/不可见时抛错，绝不返回 (0,0) 静默点击。
 * @param allowScroll 为 true 时先滚动一次到元素，再等待位置稳定
 */
export async function requireVisibleCenterWith(
  evaluate: EvaluateFn,
  selector: string,
  timeoutMs: number,
  allowScroll = true,
  signal?: AbortSignal,
): Promise<Point> {
  if (!selector || !selector.trim()) throw new Error("selector is required");
  let result = await queryVisibleCenterWith(evaluate, selector, timeoutMs, signal);
  if (!result.exists) throw new Error(`element not found: ${selector}`);
  if (!result.visible && allowScroll) {
    const scrolled = await evaluate(scrollExpression(selector), timeoutMs, signal);
    if (scrolled === true) result = await waitForStableCenter(evaluate, selector, timeoutMs, signal);
  }
  if (!result.visible || !result.center) {
    throw new Error(`target center not visible (${selector})${result.reason ? `: ${result.reason}` : ""}`);
  }
  return result.center;
}

/** 查询元素可见中心（主文档）。 */
export function queryVisibleCenter(
  driver: Driver,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<VisibleCenter> {
  return queryVisibleCenterWith(mainEvaluator(driver), selector, timeoutMs, signal);
}

/** 取元素可见中心（主文档）。 */
export function requireVisibleCenter(
  driver: Driver,
  selector: string,
  timeoutMs: number,
  allowScroll = true,
  signal?: AbortSignal,
): Promise<Point> {
  return requireVisibleCenterWith(mainEvaluator(driver), selector, timeoutMs, allowScroll, signal);
}

/**
 * 取元素自身完整矩形（用于元素截图）；先滚动一次，再返回视口坐标。
 * 与 `rect`（视口交集）不同，这里可能超出视口，交给截图按真实情况标记 beyondViewport。
 */
export async function requireElementRect(
  driver: Driver,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Rect> {
  if (!selector || !selector.trim()) throw new Error("selector is required");
  const evaluate = mainEvaluator(driver);
  await evaluate(scrollExpression(selector), timeoutMs, signal);
  const result = asVisibleCenter(await evaluate(centerExpression(selector), timeoutMs, signal));
  if (!result.exists) throw new Error(`element not found: ${selector}`);
  const fullRect = result.fullRect ?? result.rect;
  if (!fullRect || fullRect.width <= 0 || fullRect.height <= 0) {
    throw new Error(`element has zero size: ${selector}`);
  }
  return fullRect;
}

/** 有界轮询直到条件成立；超时返回 false（调用方决定报错口径）。 */
export async function pollUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw new Error("command canceled");
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** 读取字符串字段；缺失或类型不符返回空串。 */
export function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** 读取布尔字段；兼容 "true"/"1"/"false"/"0"。 */
export function bool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
    if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  }
  return undefined;
}

/** 读取整数字段；兼容数字与数字字符串。 */
export function int(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return undefined;
}
