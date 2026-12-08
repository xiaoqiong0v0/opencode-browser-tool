import type { Driver, Json, Point, TouchPointInput } from "../shared/types.js";
import { click } from "./click.js";
import {
  mainEvaluator,
  requireVisibleCenterNoScrollWith,
} from "./selector.js";
import { assertNotCanceled, sleep } from "./wait.js";

/** 最大同时触摸点数（与 Driver 的仿真上限一致）。 */
const MAX_TOUCH_POINTS = 5;
/** move 插值步数上限。 */
const MAX_TOUCH_STEPS = 1000;
/** swipe 默认插值步数（与 1.16 一致）。 */
const DEFAULT_TOUCH_STEPS = 8;

/** 触摸点目标：视口坐标或取可视中心的选择器。 */
type TouchTargetSpec = { kind: "point"; x: number; y: number } | { kind: "selector"; selector: string };

/** 输入侧点描述（radius/force 缺省 1 / 1.0）。 */
export interface TouchPointSpec {
  target: TouchTargetSpec;
  radius: number;
  force: number;
}

/** 触摸动作（down/move/up/wait）。 */
export type TouchAction =
  | { type: "down"; points: TouchPointSpec[] }
  | { type: "move"; points: TouchPointSpec[]; steps: number; delayMs: number }
  | { type: "up" }
  | { type: "wait"; ms: number };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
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

function optionalNumber(obj: Record<string, unknown>, key: string, fallback: number): number {
  if (obj[key] === undefined) return fallback;
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`"${key}" must be a finite number`);
  }
  return value;
}

/** 字段存在时必须是有限数；缺省为 undefined。 */
function pointNumber(obj: Record<string, unknown>, key: string): number | undefined {
  if (obj[key] === undefined) return undefined;
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`"${key}" must be a finite number`);
  }
  return value;
}

/** 解析 `"x,y"`（swipe 用；错误前缀按命令名）。 */
function parsePointText(text: unknown, prefix: string): Point {
  if (typeof text !== "string") {
    throw new Error(`${prefix}: --from/--to "x,y" is required`);
  }
  const parts = text.split(",");
  if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
    throw new Error(`${prefix}: invalid point "${text}" (expected "x,y")`);
  }
  const x = Number(parts[0].trim());
  const y = Number(parts[1].trim());
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error(`${prefix}: invalid point "${text}" (expected "x,y")`);
  }
  return { x, y };
}

function parsePointSpec(value: unknown): TouchPointSpec {
  if (!isRecord(value)) throw new Error("point must be an object");
  ensureAllowed(value, ["x", "y", "selector", "align", "radius", "force"], "point");
  const radius = optionalNumber(value, "radius", 1);
  const force = optionalNumber(value, "force", 1);
  if (radius < 0) throw new Error("radius must be >= 0");
  if (force < 0) throw new Error("force must be >= 0");
  let selector: string | undefined;
  if (value.selector !== undefined) {
    if (typeof value.selector !== "string") throw new Error("selector must be a string");
    selector = value.selector.trim();
    if (!selector) throw new Error("selector must not be empty");
  }
  if (value.align !== undefined) {
    if (typeof value.align !== "string") throw new Error("align must be a string");
    if (value.align !== "center") throw new Error(`align only supports "center", got: "${value.align}"`);
  }
  const x = pointNumber(value, "x");
  const y = pointNumber(value, "y");
  if (selector !== undefined) {
    if (x !== undefined || y !== undefined) throw new Error("selector and x/y are mutually exclusive");
    return { target: { kind: "selector", selector }, radius, force };
  }
  if (x !== undefined && y !== undefined) return { target: { kind: "point", x, y }, radius, force };
  if (x !== undefined || y !== undefined) throw new Error("point requires both x and y");
  throw new Error("point requires selector or x/y");
}

function parsePoints(value: unknown, name: string): TouchPointSpec[] {
  if (!Array.isArray(value)) throw new Error(`${name} expects an array of points`);
  if (value.length === 0) throw new Error(`${name} requires at least one point`);
  if (value.length > MAX_TOUCH_POINTS) {
    throw new Error(`${name} supports at most ${MAX_TOUCH_POINTS} points, got: ${value.length}`);
  }
  return value.map((item) => parsePointSpec(item));
}

function parseTouchAction(value: unknown): TouchAction {
  if (!isRecord(value)) throw new Error("expected an object");
  if (value.move !== undefined) {
    ensureAllowed(value, ["move", "steps"], "move");
    const points = parsePoints(value.move, "move");
    const steps = value.steps === undefined ? 1 : requiredU64(value, "steps", "move");
    if (steps === 0 || steps > MAX_TOUCH_STEPS) {
      throw new Error(`steps must be 1..=${MAX_TOUCH_STEPS}, got: ${steps}`);
    }
    return { type: "move", points, steps, delayMs: 0 };
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) {
    throw new Error(`expected exactly one action key (down/move/up/wait), got [${keys.join(", ")}]`);
  }
  const name = keys[0];
  const params = value[name];
  switch (name) {
    case "down":
      return { type: "down", points: parsePoints(params, "down") };
    case "up": {
      if (!Array.isArray(params)) throw new Error("up expects an array");
      if (params.length !== 0) throw new Error("up expects an empty array");
      return { type: "up" };
    }
    case "wait": {
      if (!isRecord(params)) throw new Error("expected an object");
      ensureAllowed(params, ["ms"], "wait");
      return { type: "wait", ms: requiredU64(params, "ms", "wait") };
    }
    default:
      throw new Error(`unsupported action "${name}" (allowed: down, move, up, wait)`);
  }
}

/** 校验点集状态机：down 前不能 move/up；move 点数必须等于当前按下数；上限 5。 */
function validateTouchSequence(actions: TouchAction[]): void {
  let active: number | null = null;
  for (let index = 0; index < actions.length; index += 1) {
    const action = actions[index];
    const n = index + 1;
    switch (action.type) {
      case "down":
        if (active !== null) throw new Error(`touch: action #${n} down while points are active`);
        if (action.points.length > MAX_TOUCH_POINTS) {
          throw new Error(`touch: action #${n} exceeds ${MAX_TOUCH_POINTS} points`);
        }
        active = action.points.length;
        break;
      case "move":
        if (active === null) throw new Error(`touch: action #${n} move before down`);
        if (action.points.length !== active) {
          throw new Error(
            `touch: action #${n} move must include all ${active} active point(s), got ${action.points.length}`,
          );
        }
        break;
      case "up":
        if (active === null) throw new Error(`touch: action #${n} up before down`);
        active = null;
        break;
      case "wait":
        break;
    }
  }
}

/** 解析 `--actions`（接受 JSON 字符串或数组），并要求以 `up` 收尾。 */
export function parseTouchActions(raw: unknown): TouchAction[] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(`touch: actions must be a JSON array: ${errorText(error)}`);
    }
  }
  if (!Array.isArray(value)) throw new Error("touch: actions must be a JSON array");
  if (value.length === 0) throw new Error("touch: actions must not be empty");
  const actions = value.map((item, index) => {
    try {
      return parseTouchAction(item);
    } catch (error) {
      throw new Error(`touch: action #${index + 1}: ${errorText(error)}`);
    }
  });
  validateTouchSequence(actions);
  if (actions[actions.length - 1].type !== "up") {
    throw new Error("touch: actions must end with up");
  }
  return actions;
}

/** 解析单指 tap 目标（selector 与 x/y 二选一）。 */
function parseTapTarget(args: Record<string, unknown>): TouchTargetSpec {
  const selector = nonEmpty(args.selector);
  const x = numberField(args.x);
  const y = numberField(args.y);
  if (selector && (x !== undefined || y !== undefined)) {
    throw new Error("tap: selector and x/y are mutually exclusive");
  }
  if (selector) return { kind: "selector", selector };
  if (x === undefined && y === undefined) throw new Error("tap: selector or x/y is required");
  if (x === undefined || y === undefined) throw new Error("tap: both x and y are required");
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("tap: x/y must be finite numbers");
  return { kind: "point", x, y };
}

function numberField(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parsePointer(raw: unknown, fallback: "mouse" | "touch"): "mouse" | "touch" {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "string") throw new Error(`invalid pointer ${JSON.stringify(raw)} (expected mouse|touch)`);
  const text = raw.trim().toLowerCase();
  if (text === "") return fallback;
  if (text === "mouse" || text === "touch") return text;
  throw new Error(`invalid pointer "${text}" (expected mouse|touch)`);
}

/** 解析一组点（selector 取可视中心，id 按顺序分配）。 */
async function resolvePoints(
  driver: Driver,
  specs: TouchPointSpec[],
  label: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TouchPointInput[]> {
  const points: TouchPointInput[] = [];
  for (let id = 0; id < specs.length; id += 1) {
    const spec = specs[id];
    let point: Point;
    if (spec.target.kind === "selector") {
      try {
        point = await requireVisibleCenterNoScrollWith(
          mainEvaluator(driver),
          spec.target.selector,
          timeoutMs,
          signal,
        );
      } catch (error) {
        throw new Error(`touch: ${label} ${errorText(error)}`);
      }
    } else {
      point = { x: spec.target.x, y: spec.target.y };
    }
    points.push({ id, x: point.x, y: point.y, radius: spec.radius, force: spec.force });
  }
  return points;
}

async function dispatchTouch(
  driver: Driver,
  type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel",
  points: TouchPointInput[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  await driver.target().touch.dispatch(type, points, { timeoutMs, signal });
}

/** 多指插值移动：id 稳定、radius/force 取目标值。 */
async function movePoints(
  driver: Driver,
  active: TouchPointInput[],
  targets: TouchPointInput[],
  steps: number,
  delayMs: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TouchPointInput[]> {
  const from = active.slice();
  let current = active;
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    const points: TouchPointInput[] = from.map((start, index) => {
      const target = targets[index];
      return {
        id: start.id,
        x: start.x + (target.x - start.x) * t,
        y: start.y + (target.y - start.y) * t,
        radius: target.radius,
        force: target.force,
      };
    });
    await dispatchTouch(driver, "touchMove", points, timeoutMs, signal);
    current = points;
    if (delayMs > 0) await sleep(delayMs, signal);
  }
  return current;
}

/** 执行点集动作；异常时若仍有按下点则尝试 touchCancel。 */
async function runTouchActions(
  driver: Driver,
  actions: TouchAction[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number> {
  let active: TouchPointInput[] = [];
  try {
    for (let index = 0; index < actions.length; index += 1) {
      assertNotCanceled(signal, "touch");
      const action = actions[index];
      const label = `action #${index + 1}`;
      switch (action.type) {
        case "down": {
          if (active.length > 0) throw new Error(`touch: ${label} down while points are active`);
          const points = await resolvePoints(driver, action.points, label, timeoutMs, signal);
          // 先标记已尝试按下：dispatch 超时但实际送达时，异常清理仍会 touchCancel。
          active = points;
          await dispatchTouch(driver, "touchStart", active, timeoutMs, signal);
          break;
        }
        case "move": {
          if (active.length === 0) throw new Error(`touch: ${label} move before down`);
          if (action.points.length !== active.length) {
            throw new Error(
              `touch: ${label} move must include all ${active.length} active point(s), got ${action.points.length}`,
            );
          }
          const targets = await resolvePoints(driver, action.points, label, timeoutMs, signal);
          active = await movePoints(
            driver,
            active,
            targets,
            action.steps,
            action.delayMs,
            timeoutMs,
            signal,
          );
          break;
        }
        case "up":
          if (active.length === 0) throw new Error(`touch: ${label} up before down`);
          await dispatchTouch(driver, "touchEnd", [], timeoutMs, signal);
          active = [];
          break;
        case "wait":
          await sleep(action.ms, signal);
          break;
      }
    }
    return actions.length;
  } catch (error) {
    if (active.length > 0) {
      try {
        await dispatchTouch(driver, "touchCancel", [], timeoutMs);
      } catch {
        // 不覆盖原始错误。
      }
    }
    throw error;
  }
}

/** 坐标鼠标点击（tap --pointer mouse --x/--y）。 */
async function mouseClickAt(driver: Driver, point: Point, signal?: AbortSignal): Promise<void> {
  const input = driver.target().input;
  let pressed = false;
  try {
    await input.mouse({ type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0 });
    await input.mouse({
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    pressed = true;
  } finally {
    if (pressed) {
      await input
        .mouse({
          type: "mouseReleased",
          x: point.x,
          y: point.y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        })
        .catch(() => {
          // 释放失败不让原始错误被覆盖。
        });
    }
  }
  if (signal?.aborted) throw new Error("tap: command canceled");
}

/** `touch` 命令入口：点集动作集（必须以 up 收尾）。 */
export async function touch(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const startedAt = Date.now();
  const actions = parseTouchActions(args.actions);
  const steps = await runTouchActions(driver, actions, timeoutMs, signal);
  return { touched: true, steps, elapsedMs: Date.now() - startedAt };
}

/** `tap` 命令入口：默认触摸点按，`--pointer mouse` 走鼠标点击。 */
export async function tap(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const pointer = parsePointer(args.pointer, "touch");
  const target = parseTapTarget(args);
  const startedAt = Date.now();
  if (pointer === "touch") {
    const spec: TouchPointSpec = { target, radius: 1, force: 1 };
    const steps = await runTouchActions(
      driver,
      [{ type: "down", points: [spec] }, { type: "up" }],
      timeoutMs,
      signal,
    );
    return { tapped: true, pointer: "touch", steps, elapsedMs: Date.now() - startedAt };
  }
  if (target.kind === "selector") {
    await click(driver, { selector: target.selector }, timeoutMs, signal);
  } else {
    await mouseClickAt(driver, { x: target.x, y: target.y }, signal);
  }
  return { tapped: true, pointer: "mouse", steps: 1, elapsedMs: Date.now() - startedAt };
}

/** `swipe` 命令入口：单指 down → move×steps → up。 */
export async function swipe(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const from = parsePointText(args.from, "swipe");
  const to = parsePointText(args.to, "swipe");
  const steps = args.steps === undefined || args.steps === null || args.steps === ""
    ? DEFAULT_TOUCH_STEPS
    : toInteger(args.steps, "swipe: steps must be a positive integer");
  if (steps === 0 || steps > MAX_TOUCH_STEPS) {
    throw new Error(`swipe: steps must be 1..=${MAX_TOUCH_STEPS}, got: ${steps}`);
  }
  let delayMs = 0;
  if (args.duration !== undefined && args.duration !== null && args.duration !== "") {
    const duration = toInteger(args.duration, "swipe: duration must be a non-negative integer (ms)");
    if (duration < 0) throw new Error("swipe: duration must be a non-negative integer (ms)");
    delayMs = Math.floor(duration / steps);
  }
  const startedAt = Date.now();
  const actions: TouchAction[] = [
    { type: "down", points: [{ target: { kind: "point", x: from.x, y: from.y }, radius: 1, force: 1 }] },
    {
      type: "move",
      points: [{ target: { kind: "point", x: to.x, y: to.y }, radius: 1, force: 1 }],
      steps,
      delayMs,
    },
    { type: "up" },
  ];
  const count = await runTouchActions(driver, actions, timeoutMs, signal);
  return { swiped: true, steps: count, elapsedMs: Date.now() - startedAt };
}

function toInteger(value: unknown, message: string): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : NaN;
  if (!Number.isInteger(n)) throw new Error(message);
  return n;
}

/** 触摸仿真上限（单测断言用）。 */
export { DEFAULT_TOUCH_STEPS, MAX_TOUCH_POINTS, MAX_TOUCH_STEPS };

