import type { Driver, Json, Point, ViewportInfo } from "../shared/types.js";
import { mainEvaluator, requireVisibleCenterNoScrollWith } from "./selector.js";
import { assertNotCanceled, sleep } from "./wait.js";

/** 非批次拖拽的插值步数（与 1.16 一致，足以越过拖拽阈值）。 */
const DRAG_STEPS = 8;
/** 批次 move 未指定 steps 时的默认插值步数。 */
const DEFAULT_MOVE_STEPS = 8;
/** steps 上限，避免异常输入把单次调用拖成不可控长任务。 */
const MAX_MOVE_STEPS = 1000;
/** 注入 wheel / 调整容器滚动后等待布局稳定的时间（ms）。 */
const SCROLL_SETTLE_MS = 40;

/** 拖拽目标：选择器（取可视中心）或视口 CSS 像素坐标。 */
export type DragTargetSpec =
  | { kind: "selector"; selector: string }
  | { kind: "point"; x: number; y: number };

/** 批次动作（只允许 move/press/scroll/wait/release）。 */
export type DragAction =
  | { type: "move"; target: DragTargetSpec; steps: number; delayMs: number }
  | { type: "press"; target: DragTargetSpec }
  | { type: "scroll"; selector?: string; dx: number; dy: number }
  | { type: "wait"; ms: number }
  | { type: "release"; target?: DragTargetSpec };

/** 鼠标/触摸两种拖拽宿主共用的执行接口（错误文案由外层统一加 `drag:` 前缀）。 */
interface DragHost {
  moveTo(point: Point): Promise<void>;
  press(point: Point): Promise<void>;
  dragTo(point: Point): Promise<void>;
  wheel(point: Point, dx: number, dy: number): Promise<void>;
  release(point: Point): Promise<void>;
  center(selector: string): Promise<Point>;
  scrollContainer(selector: string, dx: number, dy: number): Promise<void>;
  wait(ms: number): Promise<void>;
  /** finally 清理：关拦截、释放按键/触摸，绝不抛出。 */
  cleanup(): Promise<void>;
}

/** 执行器状态（与 1.16 的 ExecState 一一对应）。 */
interface ExecState {
  pos: Point;
  lastDest?: DragTargetSpec;
}

/** 动作名（错误信息用）。 */
function actionName(action: DragAction): string {
  return action.type;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** 解析 `"x,y"`（拖拽 `to` / source/target point 共用）。 */
function parsePointText(text: string): Point {
  const parts = text.split(",");
  if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
    throw new Error(`drag: invalid point "${text}" (expected "x,y")`);
  }
  const x = Number(parts[0].trim());
  const y = Number(parts[1].trim());
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`drag: invalid point "${text}" (expected "x,y")`);
  }
  return { x, y };
}

/** 点是否严格落在视口内（press/sourcePoint 校验）。 */
function pointInViewport(point: Point, viewport: ViewportInfo): boolean {
  return point.x >= 0 && point.x < viewport.width && point.y >= 0 && point.y < viewport.height;
}

function ensureAllowed(obj: Record<string, unknown>, allowed: string[], name: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`${name}: unsupported field "${key}" (allowed: ${allowed.join(", ")})`);
    }
  }
}

function requiredU64(obj: Record<string, unknown>, key: string, name: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name}: "${key}" must be a non-negative integer`);
  }
  return value;
}

function optionalF64(obj: Record<string, unknown>, key: string, name: string): number {
  const value = obj[key];
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name}: "${key}" must be a finite number`);
  }
  return value;
}

/** 解析 `selector` / `to` 二选一；optional=false 时缺省报错。 */
function parseTarget(
  params: unknown,
  name: string,
  optional: boolean,
): DragTargetSpec | undefined {
  if (!isRecord(params)) throw new Error("expected an object");
  const selector = nonEmpty(params.selector);
  if (params.selector !== undefined && typeof params.selector !== "string") {
    throw new Error("selector must be a string");
  }
  let point: Point | undefined;
  if (params.to !== undefined) {
    if (typeof params.to !== "string") throw new Error('"to" must be a string "x,y"');
    point = parsePointText(params.to);
  }
  if (selector && point) throw new Error("selector and to are mutually exclusive");
  if (selector) return { kind: "selector", selector };
  if (point) return { kind: "point", x: point.x, y: point.y };
  if (optional) return undefined;
  throw new Error(`${name}: selector or to is required`);
}

function parseAction(value: unknown): DragAction {
  const obj = isRecord(value) ? value : null;
  if (!obj) throw new Error("expected an object");
  const keys = Object.keys(obj);
  if (keys.length !== 1) {
    throw new Error(
      `expected exactly one action key (move/press/scroll/wait/release), got [${keys.join(", ")}]`,
    );
  }
  const name = keys[0];
  const params = obj[name];
  switch (name) {
    case "move": {
      if (!isRecord(params)) throw new Error("expected an object");
      ensureAllowed(params, ["selector", "to", "steps", "delay"], name);
      const target = parseTarget(params, name, false) as DragTargetSpec;
      const steps = params.steps === undefined ? DEFAULT_MOVE_STEPS : requiredU64(params, "steps", name);
      if (steps === 0 || steps > MAX_MOVE_STEPS) {
        throw new Error(`steps must be 1..=${MAX_MOVE_STEPS}, got: ${steps}`);
      }
      const delayMs = params.delay === undefined ? 0 : requiredU64(params, "delay", name);
      return { type: "move", target, steps, delayMs };
    }
    case "press": {
      if (!isRecord(params)) throw new Error("expected an object");
      ensureAllowed(params, ["selector", "to"], name);
      const target = parseTarget(params, name, false) as DragTargetSpec;
      return { type: "press", target };
    }
    case "scroll": {
      if (!isRecord(params)) throw new Error("expected an object");
      ensureAllowed(params, ["selector", "dx", "dy"], name);
      let selector: string | undefined;
      if (params.selector !== undefined) {
        if (typeof params.selector !== "string") throw new Error("selector must be a string");
        selector = params.selector.trim();
        if (!selector) throw new Error("selector must not be empty");
      }
      return {
        type: "scroll",
        selector,
        dx: optionalF64(params, "dx", name),
        dy: optionalF64(params, "dy", name),
      };
    }
    case "wait": {
      if (!isRecord(params)) throw new Error("expected an object");
      ensureAllowed(params, ["ms"], name);
      return { type: "wait", ms: requiredU64(params, "ms", name) };
    }
    case "release": {
      if (params === null || params === undefined) return { type: "release" };
      if (!isRecord(params)) throw new Error("expected an object");
      ensureAllowed(params, ["selector", "to"], name);
      return { type: "release", target: parseTarget(params, name, true) };
    }
    default:
      throw new Error(`unsupported action "${name}" (allowed: move, press, scroll, wait, release)`);
  }
}

/** 校验批次状态机：press 前不能 move/scroll/release；release 后不能继续动作。 */
export function validateDragActions(actions: DragAction[]): void {
  let pressed = false;
  let released = false;
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    const n = index + 1;
    if (released) {
      throw new Error(`drag: action #${n} follows release (release must be last)`);
    }
    if (action.type === "wait") continue;
    if (action.type === "press") {
      if (pressed) throw new Error(`drag: action #${n} presses while already pressed`);
      pressed = true;
      continue;
    }
    if (!pressed) {
      throw new Error(`drag: action #${n} (${actionName(action)}) before press`);
    }
    if (action.type === "release") {
      pressed = false;
      released = true;
    }
  }
  // 2.0 口径：批次必须显式以 release 收尾，避免跨调用遗留按下状态。
  if (!released) throw new Error("drag: actions must end with release");
}

/** 解析 `--actions`（接受 JSON 字符串或数组）；非法结构直接报错。 */
export function parseDragActions(raw: unknown): DragAction[] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(`drag: actions must be a JSON array: ${errorText(error)}`);
    }
  }
  if (!Array.isArray(value)) throw new Error("drag: actions must be a JSON array");
  if (value.length === 0) throw new Error("drag: actions must not be empty");
  const actions = value.map((item, index) => {
    try {
      return parseAction(item);
    } catch (error) {
      throw new Error(`drag: action #${index + 1}: ${errorText(error)}`);
    }
  });
  validateDragActions(actions);
  return actions;
}

/** 解析拖拽一侧（Tool 层已校验，Ops 侧再做一次防御性互斥检查）。 */
function parseSide(args: Record<string, unknown>, selectorKey: string, pointKey: string): DragTargetSpec {
  const selector = nonEmpty(args[selectorKey]);
  const point = nonEmpty(args[pointKey]);
  if (selector && point) throw new Error(`drag: ${selectorKey} and ${pointKey} are mutually exclusive`);
  if (selector) return { kind: "selector", selector };
  if (point) {
    const parsed = parsePointText(point);
    return { kind: "point", x: parsed.x, y: parsed.y };
  }
  throw new Error(`drag: ${selectorKey} or ${pointKey} is required`);
}

/** 解析 `--pointer`（缺省 mouse）。 */
function parsePointer(raw: unknown, fallback: "mouse" | "touch"): "mouse" | "touch" {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "string") throw new Error(`invalid pointer ${JSON.stringify(raw)} (expected mouse|touch)`);
  const text = raw.trim().toLowerCase();
  if (text === "") return fallback;
  if (text === "mouse" || text === "touch") return text;
  throw new Error(`invalid pointer "${text}" (expected mouse|touch)`);
}

/** 解析目标并做视口校验（坐标 press/source 必须落在视口内）。 */
async function resolveTarget(
  host: DragHost,
  target: DragTargetSpec,
  viewport: ViewportInfo,
  label: string,
  mustBeVisible: boolean,
): Promise<Point> {
  if (target.kind === "selector") {
    try {
      return await host.center(target.selector);
    } catch (error) {
      throw new Error(`drag: ${label} ${errorText(error)}`);
    }
  }
  const point: Point = { x: target.x, y: target.y };
  if (mustBeVisible && !pointInViewport(point, viewport)) {
    throw new Error(
      `drag: ${label} point out of viewport (${target.x},${target.y}; viewport ${viewport.width}x${viewport.height})`,
    );
  }
  return point;
}

/** 分步插值移动（可带步间等待）。 */
async function moveInterpolated(
  host: DragHost,
  state: ExecState,
  dest: Point,
  steps: number,
  delayMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const from = state.pos;
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    const point: Point = {
      x: from.x + (dest.x - from.x) * t,
      y: from.y + (dest.y - from.y) * t,
    };
    await host.dragTo(point);
    state.pos = point;
    if (delayMs > 0 && step < steps) await sleep(delayMs, signal);
  }
}

/** 非批次拖拽：先解析源/目标，再 move → press → N 步 drag → release。 */
async function runDrag(
  host: DragHost,
  source: DragTargetSpec,
  target: DragTargetSpec,
  viewport: ViewportInfo,
  steps: number,
  signal?: AbortSignal,
): Promise<number> {
  const from = await resolveTarget(host, source, viewport, "source", true);
  const to = await resolveTarget(host, target, viewport, "target", false);
  await host.moveTo(from);
  await host.press(from);
  for (let step = 1; step <= steps; step += 1) {
    assertNotCanceled(signal, "drag");
    const t = step / steps;
    await host.dragTo({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t });
  }
  await host.release(to);
  return steps;
}

/** 批次执行：顺序执行动作；错误路径只 cleanup，不产生错位 drop。 */
async function runActions(
  host: DragHost,
  actions: DragAction[],
  viewport: ViewportInfo,
  signal?: AbortSignal,
): Promise<number> {
  const state: ExecState = { pos: { x: 0, y: 0 } };
  for (let index = 0; index < actions.length; index += 1) {
    assertNotCanceled(signal, "drag");
    const action = actions[index];
    const label = `action #${index + 1} ${actionName(action)}`;
    switch (action.type) {
      case "wait":
        await host.wait(action.ms);
        break;
      case "press": {
        const point = await resolveTarget(host, action.target, viewport, label, true);
        await host.moveTo(point);
        state.pos = point;
        // press 超时/失败时由 finally 统一释放。
        await host.press(point);
        break;
      }
      case "move": {
        const dest = await resolveTarget(host, action.target, viewport, label, false);
        state.lastDest = action.target;
        await moveInterpolated(host, state, dest, action.steps, action.delayMs, signal);
        break;
      }
      case "scroll": {
        if (action.selector) {
          await resolveTarget(host, { kind: "selector", selector: action.selector }, viewport, label, false);
          await host.scrollContainer(action.selector, action.dx, action.dy);
        } else {
          await host.wheel(state.pos, action.dx, action.dy);
        }
        await host.wait(SCROLL_SETTLE_MS);
        // 滚动会改变布局：按最近一次 move 目标重算坐标（无则保持当前点），再 dragOver。
        const point = state.lastDest
          ? await resolveTarget(host, state.lastDest, viewport, label, false)
          : state.pos;
        await host.dragTo(point);
        state.pos = point;
        break;
      }
      case "release": {
        const point = action.target
          ? await resolveTarget(host, action.target, viewport, label, false)
          : state.pos;
        // 先对最终目标派发 dragOver，确保页面先收到 dragover 再触发 drop。
        await host.dragTo(point);
        await host.release(point);
        state.pos = point;
        break;
      }
    }
  }
  return actions.length;
}

/** 鼠标宿主：拦截式 HTML5 DnD（setInterceptDrags → dragIntercepted → dragEnter/dragOver/drop）。 */
class MouseDragHost implements DragHost {
  private mouseDown = false;
  private interceptAttempted = false;
  private dragging = false;
  private entered = false;
  private dragData: Json | null = null;
  private last: Point = { x: 0, y: 0 };

  constructor(
    private readonly driver: Driver,
    private readonly timeoutMs: number,
    private readonly signal?: AbortSignal,
  ) {}

  async moveTo(point: Point): Promise<void> {
    await this.driver.target().input.mouse({
      type: "mouseMoved",
      x: point.x,
      y: point.y,
      button: "none",
      buttons: 0,
    });
    this.last = point;
  }

  async press(point: Point): Promise<void> {
    if (this.mouseDown) throw new Error("drag: mouse already pressed");
    const drag = this.driver.target().drag;
    const opts = { timeoutMs: this.timeoutMs, signal: this.signal };
    this.interceptAttempted = true;
    // 先订阅再开启拦截（Driver 内部保证），避免 dragIntercepted 早于订阅丢失。
    await drag.setIntercept(true, opts);
    this.last = point;
    // 先置按下：即使 press 调用失败/超时，cleanup 也会补 release。
    this.mouseDown = true;
    await this.driver.target().input.mouse({
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    // 1~2 次小位移触发浏览器拖拽拦截。
    for (const dx of [2, 4]) {
      await this.driver.target().input.mouse({
        type: "mouseMoved",
        x: point.x + dx,
        y: point.y,
        button: "left",
        buttons: 1,
      });
    }
    this.dragData = await drag.waitForIntercepted(this.timeoutMs, this.signal);
    this.dragging = true;
  }

  async dragTo(point: Point): Promise<void> {
    if (!this.dragging || this.dragData === null) throw new Error("drag: not started (no active drag)");
    const type = this.entered ? "dragOver" : "dragEnter";
    await this.driver.target().drag.dispatch(type, point.x, point.y, this.dragData, {
      timeoutMs: this.timeoutMs,
      signal: this.signal,
    });
    this.entered = true;
    this.last = point;
  }

  async wheel(point: Point, dx: number, dy: number): Promise<void> {
    await this.driver.target().input.wheel({ x: point.x, y: point.y, deltaX: dx, deltaY: dy });
  }

  async release(point: Point): Promise<void> {
    this.last = point;
    let failure: Error | null = null;
    if (this.dragging && this.dragData !== null) {
      try {
        await this.driver.target().drag.dispatch("drop", point.x, point.y, this.dragData, {
          timeoutMs: this.timeoutMs,
          signal: this.signal,
        });
        this.dragging = false;
        this.entered = false;
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
    }
    if (this.mouseDown) {
      try {
        await this.driver.target().input.mouse({
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
        this.mouseDown = false;
      } catch (error) {
        if (!failure) failure = error instanceof Error ? error : new Error(String(error));
      }
    }
    if (failure) throw failure;
  }

  async center(selector: string): Promise<Point> {
    return requireVisibleCenterNoScrollWith(
      mainEvaluator(this.driver),
      selector,
      this.timeoutMs,
      this.signal,
    );
  }

  async scrollContainer(selector: string, dx: number, dy: number): Promise<void> {
    const script = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { error: "not found" };
      el.scrollLeft += ${dx};
      el.scrollTop += ${dy};
      return { ok: true };
    })()`;
    const value = await mainEvaluator(this.driver)(script, this.timeoutMs, this.signal);
    if (isRecord(value) && typeof value.error === "string") {
      throw new Error(`${value.error} (${selector})`);
    }
  }

  async wait(ms: number): Promise<void> {
    await sleep(ms, this.signal);
  }

  async cleanup(): Promise<void> {
    const drag = this.driver.target().drag;
    if (this.interceptAttempted) {
      try {
        await drag.setIntercept(false, { timeoutMs: this.timeoutMs });
      } catch {
        // 关闭失败不覆盖原始错误；拦截会随页面/调试器释放。
      }
      this.interceptAttempted = false;
    }
    if (this.mouseDown) {
      try {
        await this.driver.target().input.mouse({
          type: "mouseReleased",
          x: this.last.x,
          y: this.last.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });
      } catch {
        // 尽力释放。
      }
      this.mouseDown = false;
    }
    this.dragging = false;
    this.entered = false;
    this.dragData = null;
  }
}

/** 触摸宿主：复用 drag 的坐标/批次/滚动语义，底层为 touchStart/touchMove/touchEnd。 */
class TouchDragHost implements DragHost {
  private active = false;
  private last: Point = { x: 0, y: 0 };

  constructor(
    private readonly driver: Driver,
    private readonly timeoutMs: number,
    private readonly signal?: AbortSignal,
  ) {}

  async moveTo(point: Point): Promise<void> {
    // 触摸没有 hover；只记录坐标，press 时从该点 touchStart。
    this.last = point;
  }

  async press(point: Point): Promise<void> {
    if (this.active) throw new Error("touch: points already active");
    this.active = true;
    await this.driver.target().touch.dispatch(
      "touchStart",
      [{ id: 0, x: point.x, y: point.y, radius: 1, force: 1 }],
      { timeoutMs: this.timeoutMs, signal: this.signal },
    );
    this.last = point;
  }

  async dragTo(point: Point): Promise<void> {
    if (!this.active) throw new Error("touch: move before touchStart");
    await this.driver.target().touch.dispatch(
      "touchMove",
      [{ id: 0, x: point.x, y: point.y, radius: 1, force: 1 }],
      { timeoutMs: this.timeoutMs, signal: this.signal },
    );
    this.last = point;
  }

  async wheel(_point: Point, dx: number, dy: number): Promise<void> {
    const script = `(() => { window.scrollBy({ left: ${dx}, top: ${dy} }); return { ok: true }; })()`;
    const value = await mainEvaluator(this.driver)(script, this.timeoutMs, this.signal);
    if (isRecord(value) && typeof value.error === "string") {
      throw new Error(`touch: scroll failed: ${value.error}`);
    }
  }

  async release(point: Point): Promise<void> {
    if (this.active) {
      await this.driver.target().touch.dispatch("touchEnd", [], {
        timeoutMs: this.timeoutMs,
        signal: this.signal,
      });
      this.active = false;
    }
    this.last = point;
  }

  async center(selector: string): Promise<Point> {
    return requireVisibleCenterNoScrollWith(
      mainEvaluator(this.driver),
      selector,
      this.timeoutMs,
      this.signal,
    );
  }

  async scrollContainer(selector: string, dx: number, dy: number): Promise<void> {
    const script = `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return { error: "not found" };
      el.scrollLeft += ${dx};
      el.scrollTop += ${dy};
      return { ok: true };
    })()`;
    const value = await mainEvaluator(this.driver)(script, this.timeoutMs, this.signal);
    if (isRecord(value) && typeof value.error === "string") {
      throw new Error(`${value.error} (${selector})`);
    }
  }

  async wait(ms: number): Promise<void> {
    await sleep(ms, this.signal);
  }

  async cleanup(): Promise<void> {
    if (this.active) {
      try {
        await this.driver.target().touch.dispatch("touchCancel", [], { timeoutMs: this.timeoutMs });
      } catch {
        // 尽力取消。
      }
      this.active = false;
    }
  }
}

/** 非批次拖拽步数（单测断言用）。 */
export { DRAG_STEPS };

/**
 * `drag` 命令入口。
 *
 * - 非批次：`--sourceSelector/--sourcePoint` + `--targetSelector/--targetPoint`；
 * - 批次：`--actions`（press/move/scroll/wait/release，必须 release 收尾）；
 * - `--pointer touch` 复用同一坐标/批次语义，底层走触摸点集。
 */
export async function drag(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const pointer = parsePointer(args.pointer, "mouse");
  const startedAt = Date.now();
  const hasActions = args.actions !== undefined;
  if (hasActions) {
    for (const key of ["sourceSelector", "sourcePoint", "targetSelector", "targetPoint"]) {
      if (nonEmpty(args[key])) {
        throw new Error("drag: --actions cannot be combined with source/target selectors or points");
      }
    }
  }
  const actions = hasActions ? parseDragActions(args.actions) : null;
  const source = hasActions ? null : parseSide(args, "sourceSelector", "sourcePoint");
  const target = hasActions ? null : parseSide(args, "targetSelector", "targetPoint");

  const viewport = await driver.target().viewport.info();
  if (viewport.width <= 0 || viewport.height <= 0) throw new Error("drag: viewport is empty");

  const host: DragHost =
    pointer === "touch"
      ? new TouchDragHost(driver, timeoutMs, signal)
      : new MouseDragHost(driver, timeoutMs, signal);

  try {
    const steps =
      actions !== null
        ? await runActions(host, actions, viewport, signal)
        : await runDrag(host, source as DragTargetSpec, target as DragTargetSpec, viewport, DRAG_STEPS, signal);
    return { dragged: true, steps, elapsedMs: Date.now() - startedAt };
  } finally {
    await host.cleanup();
  }
}
