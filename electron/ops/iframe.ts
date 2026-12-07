import type { Driver, FrameOrigin, Json, Point } from "../shared/types.js";
import {
  asVisibleCenter,
  centerExpression,
  mainEvaluator,
  pollUntil,
  scrollExpression,
  str,
  type EvaluateFn,
} from "./selector.js";

/** 元素可见中心在 frame 内容坐标系中的位置 + 命中测试。 */
interface FrameCenter {
  exists: boolean;
  visible: boolean;
  center?: Point;
  reason?: string;
}

function frameCenter(value: Json): FrameCenter {
  const result = asVisibleCenter(value);
  return { exists: result.exists, visible: result.visible, center: result.center, reason: result.reason };
}

function frameHitExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { hit: false, hitName: null, disabled: false };
    const r = el.getBoundingClientRect();
    const hitEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const ok = !!(hitEl && (hitEl === el || (el.contains && el.contains(hitEl)) || (hitEl.contains && hitEl.contains(el))));
    return {
      hit: ok,
      hitName: hitEl ? (hitEl.id ? "#" + hitEl.id : hitEl.tagName.toLowerCase()) : null,
      disabled: !!el.disabled,
    };
  })()`;
}

/**
 * 顶层命中断言脚本：坐标换算到顶层后必须仍在视口内，
 * 且 `elementFromPoint` 命中的是 iframe 本身（页面级遮挡会命中别的元素）。
 * 宿主覆盖层是独立 webview，不在页面 DOM 中，无法从这里探测。
 */
function topHitExpression(iframeSelector: string, x: number, y: number): string {
  const literal = JSON.stringify(iframeSelector);
  return `(() => {
    const iframe = document.querySelector(${literal});
    if (!iframe) return { error: "iframe not found" };
    const inViewport = ${x} >= 0 && ${y} >= 0 && ${x} < window.innerWidth && ${y} < window.innerHeight;
    const hitEl = document.elementFromPoint(${x}, ${y});
    const hit = !!(hitEl && (hitEl === iframe || (iframe.contains && iframe.contains(hitEl)) || (hitEl.contains && hitEl.contains(iframe))));
    return {
      inViewport: inViewport,
      hit: hit,
      hitName: hitEl ? (hitEl.id ? "#" + hitEl.id : hitEl.tagName.toLowerCase()) : null,
    };
  })()`;
}

function frameFocusExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    if (el.scrollIntoView) el.scrollIntoView({ block: "center" });
    if (el.focus) el.focus();
    return { ok: document.activeElement === el };
  })()`;
}

function frameValueExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    return { value: (typeof el.value === "string") ? el.value : (el.textContent || "") };
  })()`;
}

function checkError(value: Json): void {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const error = (value as Record<string, unknown>).error;
    if (typeof error === "string" && error) throw new Error(error);
  }
}

function flag(value: Json, key: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return (value as Record<string, unknown>)[key] === true;
}

function textOf(value: Json, key: string): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const raw = (value as Record<string, unknown>)[key];
  return typeof raw === "string" ? raw : "";
}

/** 进入子 frame 的求值器（隔离世界上下文由 Driver 负责）。 */
function frameEvaluator(driver: Driver, frameId: string): EvaluateFn {
  return (script, timeoutMs, signal) => driver.target().frames.evaluate(frameId, script, { timeoutMs, signal });
}

/**
 * 把 iframe 元素滚入顶层视口并等待几何稳定后解析 frame。
 * 点击用顶层视口坐标，iframe 在视口外时直接取原样坐标会点到空处。
 *
 * 主世界的滚动只是尽力而为：iframe 是否存在以 `frames.resolve` 为准
 * （缺失时它抛 `iframe not found: <sel>`，原样透出）。滚动未生效则不等待稳定。
 */
async function resolveFrameInView(
  driver: Driver,
  iframeSelector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<FrameOrigin> {
  const scrolled = await mainEvaluator(driver)(scrollExpression(iframeSelector), timeoutMs, signal);
  let previous = await driver.target().frames.resolve(iframeSelector, { timeoutMs, signal });
  if (scrolled !== true) return previous;
  const deadline = Date.now() + Math.min(600, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const current = await driver.target().frames.resolve(iframeSelector, { timeoutMs, signal });
    if (current.originX === previous.originX && current.originY === previous.originY) return current;
    previous = current;
  }
  return previous;
}

/**
 * iframe_click：解析 iframe → 在子 frame 内取可见中心与命中测试 →
 * 换算到顶层视口坐标后发鼠标序列。子 frame 内被遮挡时明确报错。
 */
export async function iframeClick(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const iframeSelector = str(args.iframeSelector);
  if (!iframeSelector) throw new Error("iframeSelector is required");
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const origin = await resolveFrameInView(driver, iframeSelector, timeoutMs, signal);
  const evaluate = frameEvaluator(driver, origin.frameId);
  // 先滚帧内目标：元素 scrollIntoView 会连带滚动顶层页面，
  // 必须在它之后再解析一次顶层原点，否则点击坐标是过期的。
  const scrolled = await evaluate(scrollExpression(selector), timeoutMs, signal);
  if (scrolled !== true) throw new Error(`element not found: ${selector}`);
  const settled = await resolveFrameInView(driver, iframeSelector, timeoutMs, signal);
  const center = frameCenter(await evaluate(centerExpression(selector), timeoutMs, signal));
  if (!center.exists) throw new Error(`element not found: ${selector}`);
  if (!center.visible || !center.center) {
    throw new Error(`target center not visible in iframe (${selector})${center.reason ? `: ${center.reason}` : ""}`);
  }
  const hit = await evaluate(frameHitExpression(selector), timeoutMs, signal);
  if (!flag(hit, "hit")) {
    throw new Error(
      `element is covered at its center, mouse not dispatched: ${selector} (hit: ${textOf(hit, "hitName") || "(none)"})`,
    );
  }
  const x = settled.originX + center.center.x;
  const y = settled.originY + center.center.y;
  // 帧内命中只证明没被子 frame 内部元素遮挡；换算到顶层后还要确认
  // 坐标仍在顶层视口内，且页面级命中确实落在该 iframe 上（1.x ensure_reachable）。
  const top = await mainEvaluator(driver)(topHitExpression(iframeSelector, x, y), timeoutMs, signal);
  checkError(top);
  if (!flag(top, "inViewport")) {
    throw new Error(
      `element center is outside the top-level viewport: ${selector} (x=${x.toFixed(1)}, y=${y.toFixed(1)})`,
    );
  }
  if (!flag(top, "hit")) {
    throw new Error(
      `element is covered at its center, mouse not dispatched: ${selector} (hit: ${textOf(top, "hitName") || "(none)"})`,
    );
  }
  if (flag(hit, "disabled")) {
    throw new Error(`element is disabled, click not dispatched: ${selector}`);
  }
  const input = driver.target().input;
  let pressed = false;
  try {
    await input.mouse({ type: "mouseMoved", x, y, button: "none", buttons: 0 });
    await input.mouse({ type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    pressed = true;
  } finally {
    if (pressed) {
      await input
        .mouse({ type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 })
        .catch(() => {
          // 释放失败不覆盖原始错误；按钮清理已尽力。
        });
    }
  }
  return { clicked: true, x, y };
}

/**
 * iframe_fill：进入子 frame 聚焦 → 全选 → 输入 → 读回校验。
 * 读回轮询在子 frame 上下文内进行（40ms × 有界预算）。
 */
export async function iframeFill(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const iframeSelector = str(args.iframeSelector);
  if (!iframeSelector) throw new Error("iframeSelector is required");
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const value = str(args.value);
  const origin = await driver.target().frames.resolve(iframeSelector, { timeoutMs, signal });
  const evaluate = frameEvaluator(driver, origin.frameId);

  const focused = await evaluate(frameFocusExpression(selector), timeoutMs, signal);
  checkError(focused);
  if (!flag(focused, "ok")) {
    throw new Error(`element is not focusable in iframe: ${selector} (focus() did not take)`);
  }
  const selectAll = await evaluate(
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { error: "element not found" };
      try { if (el.select) el.select(); } catch (error) {}
      try {
        if (typeof el.setSelectionRange === "function" && typeof el.value === "string") {
          el.setSelectionRange(0, el.value.length);
        }
      } catch (error) {}
      return { ok: true };
    })()`,
    timeoutMs,
    signal,
  );
  checkError(selectAll);
  if (value === "") await driver.target().input.pressKey("Delete");
  else await driver.target().input.insertText(value);

  let actual = textOf(await evaluate(frameValueExpression(selector), timeoutMs, signal), "value");
  if (actual !== value) {
    const budget = Math.min(timeoutMs, 2500);
    await pollUntil(
      async () => {
        actual = textOf(await evaluate(frameValueExpression(selector), budget, signal), "value");
        return actual === value;
      },
      budget,
      40,
      signal,
    );
  }
  if (actual !== value) {
    throw new Error(`iframe fill verification failed: expected ${JSON.stringify(value)}, got ${JSON.stringify(actual)}`);
  }
  return { filled: true };
}
