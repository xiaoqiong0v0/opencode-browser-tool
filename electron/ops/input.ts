import type { Driver, Json } from "../shared/types.js";
import {
  int,
  mainEvaluator,
  pollUntil,
  requireVisibleCenterWith,
  scrollExpression,
  str,
  type EvaluateFn,
} from "./selector.js";

/** 读回校验预算上限（与 1.x 一致：模型传更小值可快失败）。 */
export const VERIFY_TIMEOUT_MS = 2500;
/** 读回轮询间隔（ms）。 */
const VERIFY_POLL_MS = 40;

function verifyBudget(timeoutMs: number): number {
  return Math.min(timeoutMs, VERIFY_TIMEOUT_MS);
}

/** JS 返回 `{error}` 时抛错（1.x 同口径：不把「没找到元素」当成功）。 */
function checkError(value: Json): void {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const error = (value as Record<string, unknown>).error;
    if (typeof error === "string" && error) throw new Error(error);
  }
}

function focusExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    if (el.scrollIntoView) el.scrollIntoView({ block: "center" });
    if (el.focus) el.focus();
    return { ok: document.activeElement === el };
  })()`;
}

function selectAllExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    try { if (el.select) el.select(); } catch (error) {}
    try {
      if (typeof el.setSelectionRange === "function" && typeof el.value === "string") {
        el.setSelectionRange(0, el.value.length);
      }
    } catch (error) {}
    if (el.isContentEditable) {
      const r = document.createRange();
      r.selectNodeContents(el);
      const s = window.getSelection();
      if (s) { s.removeAllRanges(); s.addRange(r); }
    }
    return { ok: true };
  })()`;
}

function readValueExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    return { value: (typeof el.value === "string") ? el.value : (el.textContent || "") };
  })()`;
}

/**
 * 聚焦目标元素；`focus()` 未生效（不可聚焦）时明确报错，
 * 避免后续键盘输入静默落到 body 或别的元素。
 */
export async function focusElement(
  driver: Driver,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const value = await mainEvaluator(driver)(focusExpression(selector), timeoutMs, signal);
  checkError(value);
  const ok = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>).ok === true
    : false;
  if (!ok) {
    throw new Error(
      `element is not focusable: ${selector} (focus() did not take; add tabindex or use a focusable element)`,
    );
  }
}

async function selectAll(
  driver: Driver,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  checkError(await mainEvaluator(driver)(selectAllExpression(selector), timeoutMs, signal));
}

async function readValue(
  driver: Driver,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const value = await mainEvaluator(driver)(readValueExpression(selector), timeoutMs, signal);
  checkError(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const raw = (value as Record<string, unknown>).value;
  return typeof raw === "string" ? raw : "";
}

async function waitValue(
  driver: Driver,
  selector: string,
  expected: string,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<string> {
  let actual = await readValue(driver, selector, budgetMs, signal);
  if (actual === expected) return actual;
  await pollUntil(
    async () => {
      actual = await readValue(driver, selector, budgetMs, signal);
      return actual === expected;
    },
    budgetMs,
    VERIFY_POLL_MS,
    signal,
  );
  return actual;
}

/**
 * fill：聚焦 → 全选 → 输入（替换语义）→ 读回校验。
 * 空值用 Delete 清掉选中内容（insertText("") 可能为空操作）。
 */
export async function fill(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const value = str(args.value);
  await focusElement(driver, selector, timeoutMs, signal);
  await selectAll(driver, selector, timeoutMs, signal);
  if (value === "") {
    await driver.target().input.pressKey("Delete");
  } else {
    await driver.target().input.insertText(value);
  }
  const actual = await waitValue(driver, selector, value, verifyBudget(timeoutMs), signal);
  if (actual !== value) {
    throw new Error(`fill verification failed: expected ${JSON.stringify(value)}, got ${JSON.stringify(actual)}`);
  }
  return { filled: true };
}

/** clear：聚焦 → 全选 → Delete → 读回校验（确保产生 input 事件）。 */
export async function clear(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  await focusElement(driver, selector, timeoutMs, signal);
  await selectAll(driver, selector, timeoutMs, signal);
  await driver.target().input.pressKey("Delete");
  const actual = await waitValue(driver, selector, "", verifyBudget(timeoutMs), signal);
  if (actual !== "") {
    throw new Error(`clear verification failed: expected empty value, got ${JSON.stringify(actual)}`);
  }
  return { cleared: true };
}

/** `type` 单次插入上限（字节；与插件侧同口径）。 */
export const TYPE_TEXT_MAX_BYTES = 8 * 1024;

function selectInfoExpression(selector: string, value: string): string {
  const literal = JSON.stringify(selector);
  const valueLiteral = JSON.stringify(value);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    if (el.tagName !== "SELECT") return { error: "not a select element" };
    let index = -1;
    let matchedBy = "value";
    let targetValue = "";
    for (let i = 0; i < el.options.length; i++) {
      if (el.options[i].value === ${valueLiteral}) {
        index = i; targetValue = el.options[i].value; break;
      }
    }
    if (index < 0) {
      for (let i = 0; i < el.options.length; i++) {
        if ((el.options[i].text || "").trim() === ${valueLiteral}) {
          index = i; targetValue = el.options[i].value; matchedBy = "label"; break;
        }
      }
    }
    return {
      multiple: !!el.multiple,
      size: el.size || 0,
      selectedIndex: el.selectedIndex,
      targetIndex: index,
      matchedBy: matchedBy,
      targetValue: targetValue,
    };
  })()`;
}

/** DOM 兜底选择：按 value 命中，找不到再按 label 命中，然后派发 input/change。 */
function setSelectExpression(selector: string, value: string): string {
  const literal = JSON.stringify(selector);
  const valueLiteral = JSON.stringify(value);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    if (el.tagName !== "SELECT") return { error: "not a select element" };
    let target = null;
    for (let i = 0; i < el.options.length; i++) {
      if (el.options[i].value === ${valueLiteral}) { target = el.options[i]; break; }
    }
    if (!target) {
      for (let i = 0; i < el.options.length; i++) {
        if ((el.options[i].text || "").trim() === ${valueLiteral}) { target = el.options[i]; break; }
      }
    }
    if (!target) return { error: "option not found: " + ${valueLiteral} };
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
    if (setter && setter.set) setter.set.call(el, target.value); else el.value = target.value;
    target.selected = true;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, value: el.value, text: target.text };
  })()`;
}

/**
 * select：单值 `<select>` 走可信键盘（聚焦 + 方向键 + 读回）；
 * multiple / size>1 无可信键盘路径，改为 DOM 赋值并派发 input/change。
 */
export async function select(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const value = str(args.value);
  if (!value) throw new Error("value is required");
  const evaluate = mainEvaluator(driver);
  const infoValue = await evaluate(selectInfoExpression(selector, value), timeoutMs, signal);
  checkError(infoValue);
  const info = (infoValue ?? {}) as Record<string, unknown>;
  const targetIndex = typeof info.targetIndex === "number" ? info.targetIndex : -1;
  if (targetIndex < 0) throw new Error(`option not found: ${value}`);
  // label 命中时输入值与 option.value 不同，读回校验必须对齐“实际被选中的 option”。
  const targetValue = typeof info.targetValue === "string" ? info.targetValue : value;
  const multiple = info.multiple === true || (typeof info.size === "number" && info.size > 1);
  if (!multiple) {
    await focusElement(driver, selector, timeoutMs, signal);
    const selectedIndex = typeof info.selectedIndex === "number" ? info.selectedIndex : 0;
    const delta = targetIndex - selectedIndex;
    const key = delta >= 0 ? "ArrowDown" : "ArrowUp";
    for (let i = 0; i < Math.abs(delta); i += 1) {
      await driver.target().input.pressKey(key);
    }
    const actual = await waitValue(driver, selector, targetValue, verifyBudget(timeoutMs), signal);
    if (actual !== targetValue) {
      throw new Error(
        `select verification failed: expected ${JSON.stringify(targetValue)}, got ${JSON.stringify(actual)}`,
      );
    }
    return { selected: true, value: actual };
  }
  const result = await evaluate(setSelectExpression(selector, value), timeoutMs, signal);
  checkError(result);
  const actual = result && typeof result === "object" && !Array.isArray(result)
    ? (result as Record<string, unknown>).value
    : "";
  return { selected: true, value: typeof actual === "string" ? actual : "" };
}

/** `type`：有 selector 先聚焦；插入文本（不清空）；可选补发 Enter。 */
export async function typeText(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const text = str(args.text);
  if (text === "") throw new Error("type: text is required (empty text would insert nothing)");
  const bytes = Buffer.byteLength(text, "utf-8");
  if (bytes > TYPE_TEXT_MAX_BYTES) {
    throw new Error(`type: text too large (${bytes} bytes, max ${TYPE_TEXT_MAX_BYTES} bytes)`);
  }
  const selector = str(args.selector);
  const enter = args.enter === true;
  if (selector) await focusElement(driver, selector, timeoutMs, signal);
  await driver.target().input.insertText(text);
  if (enter) await driver.target().input.pressKey("Enter");
  return { inserted: [...text].length, focused: Boolean(selector), entered: enter };
}

/** hover：移动到可视中心，不发点击；轮询 `:hover` 确认，未生效则重发（有界）。 */
export async function hover(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const center = await requireVisibleCenterWith(mainEvaluator(driver), selector, timeoutMs, true, signal);
  const pollMs = Math.min(timeoutMs, 250);
  const hoveredExpression = `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { error: "element not found" };
    return { hovered: el.matches(":hover") };
  })()`;
  const isHovered = async (): Promise<boolean> => {
    const value = await mainEvaluator(driver)(hoveredExpression, timeoutMs, signal);
    checkError(value);
    return Boolean(value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>).hovered === true
      : false);
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await driver.target().input.mouse({ type: "mouseMoved", x: center.x, y: center.y, button: "none", buttons: 0 });
    if (await pollUntil(isHovered, pollMs, 40, signal)) {
      return { hovered: true, x: center.x, y: center.y };
    }
  }
  throw new Error(`hover verification failed: element did not become :hover after 5 attempts: ${selector}`);
}

/** press_key：可选聚焦，然后按 CDP 注入一次按下+抬起。 */
export async function pressKey(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const key = str(args.key);
  if (!key) throw new Error("key is required");
  const selector = str(args.selector);
  if (selector) await focusElement(driver, selector, timeoutMs, signal);
  await driver.target().input.pressKey(key);
  return { pressed: key };
}

/** 滚轮事件使用的最小原点（页面级滚动时把指针放在视口中心）。 */
async function wheelOrigin(driver: Driver): Promise<{ x: number; y: number }> {
  const viewport = await driver.target().viewport.info();
  return { x: Math.floor(viewport.width / 2), y: Math.floor(viewport.height / 2) };
}

function scrollPositionExpression(): string {
  return "({ x: Math.round(window.scrollX), y: Math.round(window.scrollY) })";
}

async function scrollPosition(driver: Driver, timeoutMs: number, signal?: AbortSignal): Promise<{ x: number; y: number }> {
  const value = await mainEvaluator(driver)(scrollPositionExpression(), timeoutMs, signal);
  const data = (value ?? {}) as Record<string, unknown>;
  return { x: Number(data.x) || 0, y: Number(data.y) || 0 };
}

/** 滚动稳定等待：连续 3 次采样不变视为稳定；超时如实返回 `stable:false`。 */
async function waitScrollStable(
  driver: Driver,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stable: boolean; timedOut: boolean; x: number; y: number; waitedMs: number }> {
  const start = Date.now();
  const deadline = start + Math.min(timeoutMs, 3000);
  let last = await scrollPosition(driver, timeoutMs, signal);
  let stable = 0;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const current = await scrollPosition(driver, timeoutMs, signal);
    if (current.x === last.x && current.y === last.y) stable += 1;
    else {
      stable = 0;
      last = current;
    }
    if (stable >= 3) {
      return { stable: true, timedOut: false, x: current.x, y: current.y, waitedMs: Date.now() - start };
    }
    if (Date.now() >= deadline) {
      return { stable: false, timedOut: true, x: current.x, y: current.y, waitedMs: Date.now() - start };
    }
  }
}

/** scroll：按方向 + 距离滚动（无 dx/dy 时）；容器选择器可选，否则滚页面。 */
export async function scroll(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  let deltaX = 0;
  let deltaY = 0;
  // {dx,dy} 精确偏移优先（1.x 同口径）；否则按 direction/amount 语义滚动。
  if (args.dx !== undefined || args.dy !== undefined) {
    deltaX = int(args.dx) ?? 0;
    deltaY = int(args.dy) ?? 0;
  } else {
    const direction = str(args.direction) || "down";
    const amount = typeof args.amount === "number" || typeof args.amount === "string"
      ? Number(args.amount) || 300
      : 300;
    switch (direction) {
      case "down":
        deltaY = amount;
        break;
      case "up":
        deltaY = -amount;
        break;
      case "right":
        deltaX = amount;
        break;
      case "left":
        deltaX = -amount;
        break;
      default:
        throw new Error(`unknown direction: ${direction} (up/down/left/right)`);
    }
  }
  const selector = str(args.selector);
  if (selector) {
    const containerExpression = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { error: "element not found" };
      el.scrollLeft += ${deltaX};
      el.scrollTop += ${deltaY};
      return { ok: true, x: Math.round(el.scrollLeft), y: Math.round(el.scrollTop) };
    })()`;
    const result = await mainEvaluator(driver)(containerExpression, timeoutMs, signal);
    checkError(result);
    const data = (result ?? {}) as Record<string, unknown>;
    return { scrolled: true, stable: true, timedOut: false, x: Number(data.x) || 0, y: Number(data.y) || 0, waitedMs: 0 };
  }
  const origin = await wheelOrigin(driver);
  await driver.target().input.wheel({ x: origin.x, y: origin.y, deltaX, deltaY });
  const settled = await waitScrollStable(driver, timeoutMs, signal);
  return { scrolled: true, ...settled };
}

/** 元素是否与视口相交（有尺寸）。 */
function elementInViewportExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { exists: false, inViewport: false };
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const ok = r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    return { exists: true, inViewport: !!ok };
  })()`;
}

/** 兜底：显式把元素在各级可滚动祖先（内层容器）居中，再对窗口 scrollBy。 */
function bringAncestorsExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    let node = el.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      const cs = getComputedStyle(node);
      const oy = cs.overflowY;
      if ((oy === "auto" || oy === "scroll" || oy === "overlay") &&
          node.scrollHeight > node.clientHeight + 1) {
        const r = el.getBoundingClientRect();
        const nr = node.getBoundingClientRect();
        node.scrollTop += (r.top - nr.top) - (node.clientHeight - r.height) / 2;
      }
      node = node.parentElement;
    }
    const r = el.getBoundingClientRect();
    window.scrollBy(0, r.top - (window.innerHeight - r.height) / 2);
    return { ok: true };
  })()`;
}

async function elementInViewport(
  evaluate: EvaluateFn,
  selector: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const value = await evaluate(elementInViewportExpression(selector), timeoutMs, signal);
  checkError(value);
  return Boolean(value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>).inViewport === true
    : false);
}

/** 滚动稳定采样次数（与 1.x 一致：连续 3 次窗口位置不变视为稳定）。 */
const SCROLL_STABLE_SAMPLES = 3;
const SCROLL_POLL_MS = 50;

/**
 * 等待元素进入视口且窗口滚动位置稳定；`waitMs` 为本轮等待预算，
 * 不再硬截 3s（1.x 同口径）。超时返回真实 stable 状态，由调用方决定返回口径。
 */
async function waitElementInView(
  driver: Driver,
  evaluate: EvaluateFn,
  selector: string,
  waitMs: number,
  evalTimeoutMs: number,
  signal?: AbortSignal,
): Promise<{ reached: boolean; stable: boolean }> {
  const deadline = Date.now() + waitMs;
  let last = await scrollPosition(driver, evalTimeoutMs, signal);
  let stable = 0;
  for (;;) {
    if (signal?.aborted) throw new Error("command canceled");
    const inView = await elementInViewport(evaluate, selector, evalTimeoutMs, signal);
    if (inView && stable >= SCROLL_STABLE_SAMPLES) return { reached: true, stable: true };
    if (Date.now() >= deadline) return { reached: false, stable: stable >= SCROLL_STABLE_SAMPLES };
    await new Promise((resolve) => setTimeout(resolve, SCROLL_POLL_MS));
    const current = await scrollPosition(driver, evalTimeoutMs, signal);
    if (current.x === last.x && current.y === last.y) stable += 1;
    else {
      stable = 0;
      last = current;
    }
  }
}

/**
 * scroll_to_element：滚到元素并确认进入视口；未到达时用显式逐级滚动兜底一次，
 * 仍失败则如实返回 reached:false + reason（stable 取真实滚动采样结果）。
 */
export async function scrollToElement(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const evaluate = mainEvaluator(driver);
  const start = Date.now();
  const scrolled = await evaluate(scrollExpression(selector), timeoutMs, signal);
  if (scrolled !== true) throw new Error(`element not found: ${selector}`);
  const first = await waitElementInView(driver, evaluate, selector, timeoutMs, timeoutMs, signal);
  if (first.reached) {
    return {
      scrolled: true,
      reached: true,
      inViewport: true,
      stable: first.stable,
      timedOut: false,
      waitedMs: Date.now() - start,
    };
  }
  // 兜底：嵌套滚动容器上 scrollIntoView 可能停在中途，显式逐级居中后再等一轮。
  await evaluate(bringAncestorsExpression(selector), timeoutMs, signal);
  const second = await waitElementInView(driver, evaluate, selector, timeoutMs, timeoutMs, signal);
  const inViewport = await elementInViewport(evaluate, selector, timeoutMs, signal);
  if (second.reached) {
    return {
      scrolled: true,
      reached: true,
      inViewport,
      stable: second.stable,
      timedOut: false,
      waitedMs: Date.now() - start,
    };
  }
  return {
    scrolled: true,
    reached: false,
    inViewport,
    stable: second.stable,
    timedOut: true,
    waitedMs: Date.now() - start,
    reason: "element not brought into view (possibly outside the document's scrollable range)",
  };
}
