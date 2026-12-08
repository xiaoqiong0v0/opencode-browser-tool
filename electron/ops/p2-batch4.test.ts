import assert from "node:assert/strict";
import test from "node:test";
import { parseDragActions } from "./drag.js";
import { createOps } from "./index.js";
import { parseTouchActions } from "./touch.js";
import { silentLogger } from "../shared/logger.js";
import { FakeDriver } from "./testing/fake-driver.js";

function runtime(driver: FakeDriver) {
  return createOps({
    driver,
    logger: silentLogger,
    clock: () => 1000,
    defaultTimeoutMs: 2000,
  });
}

interface CenterMap {
  [selector: string]: { x: number; y: number } | null;
}

/** 按选择器返回可见中心；滚动脚本返回 ok；其它脚本返回 null。 */
function geometryDriver(centers: CenterMap): FakeDriver {
  return new FakeDriver({
    evaluate: (script) => {
      if (script.includes("el.scrollLeft +=")) return { ok: true };
      if (script.includes("window.scrollBy")) return { ok: true };
      for (const [selector, point] of Object.entries(centers)) {
        if (!script.includes(JSON.stringify(selector))) continue;
        if (!point) return { exists: false, visible: false, reason: "element not found" };
        return {
          exists: true,
          visible: true,
          center: point,
          rect: { x: point.x - 1, y: point.y - 1, width: 2, height: 2 },
        };
      }
      return null;
    },
  });
}

function dispatchTypes(driver: FakeDriver): string[] {
  return driver.callsOf("drag.dispatch").map((call) => (call.args as { type: string }).type);
}

test("drag: 选择器模式使用可视中心并走拦截式 DnD", async () => {
  const driver = geometryDriver({ "#source": { x: 10, y: 20 }, "#target": { x: 90, y: 80 } });
  const ops = runtime(driver);
  const data = (await ops.execute("drag", {
    sourceSelector: "#source",
    targetSelector: "#target",
  })) as { dragged: boolean; steps: number };

  assert.equal(data.dragged, true);
  assert.equal(data.steps, 8);
  const centerScripts = driver
    .callsOf("evaluate")
    .map((call) => (call.args as { script: string }).script)
    .filter((script) => script.includes("getBoundingClientRect"));
  assert.equal(centerScripts.length, 2);
  assert.match(centerScripts[0], /window\.innerWidth/);

  // 先订阅/开启拦截，结束时关闭（幂等清理）。
  assert.deepEqual(
    driver.callsOf("drag.setIntercept").map((call) => (call.args as { enabled: boolean }).enabled),
    [true, false],
  );
  const mouse = driver.callsOf("input.mouse").map((call) => call.args as Record<string, unknown>);
  assert.deepEqual([mouse[0].type, mouse[0].x, mouse[0].y], ["mouseMoved", 10, 20]);
  assert.equal(mouse[1].type, "mousePressed");
  // 拦截式拖拽：dragEnter → dragOver×7 → drop（协议类型是 drop）。
  const types = dispatchTypes(driver);
  assert.equal(types[0], "dragEnter");
  assert.equal(types.filter((type) => type === "dragOver").length, 7);
  assert.equal(types[types.length - 1], "drop");
  const drop = driver.callsOf("drag.dispatch").at(-1)?.args as { x: number; y: number };
  assert.deepEqual([drop.x, drop.y], [90, 80]);
  assert.equal(mouse.at(-1)?.type, "mouseReleased");
});

test("drag: 坐标模式按视口坐标投递，越界 sourcePoint 在发事件前报错", async () => {
  const driver = geometryDriver({});
  const ops = runtime(driver);
  await ops.execute("drag", { sourcePoint: "10,20", targetPoint: "500,600" });
  const dispatch = driver.callsOf("drag.dispatch").at(-1)?.args as { x: number; y: number };
  assert.deepEqual([dispatch.x, dispatch.y], [500, 600]);

  const blocked = geometryDriver({});
  const blockedOps = runtime(blocked);
  await assert.rejects(
    () => blockedOps.execute("drag", { sourcePoint: "900,20", targetPoint: "10,10" }),
    /source point out of viewport/,
  );
  assert.equal(blocked.callsOf("input.mouse").length, 0);
  assert.equal(blocked.callsOf("drag.setIntercept").length, 0);
});

test("drag: 不可见目标在发事件前报错", async () => {
  const driver = geometryDriver({ "#source": { x: 10, y: 20 }, "#target": null });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("drag", { sourceSelector: "#source", targetSelector: "#target" }),
    /drag: target not found \(#target\)/,
  );
  assert.equal(driver.callsOf("input.mouse").length, 0);
  assert.equal(driver.callsOf("drag.setIntercept").length, 0);
});

test("drag: 批次缺 release / 状态机非法直接报错", () => {
  assert.throws(() => parseDragActions('[{"press":{"to":"1,1"}}]'), /must end with release/);
  assert.throws(() => parseDragActions('[{"press":{"to":"1,1"}},{"release":{}},{"wait":{"ms":1}}]'), /follows release/);
  assert.throws(() => parseDragActions('[{"move":{"to":"1,1"}},{"press":{"to":"1,1"}},{"release":{}}]'), /before press/);
  assert.throws(() => parseDragActions('[{"press":{"to":"1,1"}},{"click":{}}]'), /unsupported action/);
  assert.throws(() => parseDragActions("[]"), /must not be empty/);
});

test("drag: 批次 press→scroll→wait→release 完整执行并 drop", async () => {
  const driver = geometryDriver({ "#list": { x: 40, y: 40 } });
  const ops = runtime(driver);
  const data = (await ops.execute("drag", {
    actions:
      '[{"press":{"to":"10,10"}},{"scroll":{"selector":"#list","dy":100}},{"wait":{"ms":5}},{"release":{"to":"20,30"}}]',
  })) as { dragged: boolean; steps: number };
  assert.equal(data.dragged, true);
  assert.equal(data.steps, 4);
  const evaluated = driver.callsOf("evaluate").map((call) => (call.args as { script: string }).script);
  assert.ok(evaluated.some((script) => script.includes("scrollTop += 100")));
  const drop = driver.callsOf("drag.dispatch").at(-1)?.args as { type: string; x: number; y: number };
  assert.deepEqual([drop.type, drop.x, drop.y], ["drop", 20, 30]);
});

test("drag: press 未收到 dragIntercepted 时释放并关拦截", async () => {
  const driver = geometryDriver({});
  driver.drag.failWait = true;
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("drag", { sourcePoint: "10,10", targetPoint: "20,20" }),
    /not started/,
  );
  assert.equal(driver.callsOf("drag.setIntercept").at(-1)?.args !== undefined, true);
  assert.equal(
    (driver.callsOf("drag.setIntercept").at(-1)?.args as { enabled: boolean }).enabled,
    false,
  );
  assert.equal(driver.callsOf("input.mouse").at(-1)?.args instanceof Object, true);
  assert.equal((driver.callsOf("input.mouse").at(-1)?.args as { type: string }).type, "mouseReleased");
});

test("drag --pointer touch: 走 touchStart/touchMove×8/touchEnd，不启用拦截", async () => {
  const driver = geometryDriver({});
  const ops = runtime(driver);
  const data = (await ops.execute("drag", {
    sourcePoint: "10,20",
    targetPoint: "30,40",
    pointer: "touch",
  })) as { steps: number };
  assert.equal(data.steps, 8);
  assert.equal(driver.callsOf("drag.setIntercept").length, 0);
  const events = driver.callsOf("touch.dispatch").map((call) => call.args as { type: string; points: Array<{ id: number }> });
  assert.equal(events[0].type, "touchStart");
  assert.equal(events.filter((event) => event.type === "touchMove").length, 8);
  assert.equal(events.at(-1)?.type, "touchEnd");
  assert.ok(events.every((event) => event.points.every((point) => point.id === 0)));
});

test("touch: 点集 id 稳定、move 携带全部点、以 up 收尾", async () => {
  const driver = geometryDriver({});
  const ops = runtime(driver);
  const data = (await ops.execute("touch", {
    actions:
      '[{"down":[{"x":10,"y":10},{"x":20,"y":10}]},{"move":[{"x":10,"y":20},{"x":20,"y":20}],"steps":2},{"up":[]}]',
  })) as { touched: boolean; steps: number };
  assert.equal(data.touched, true);
  assert.equal(data.steps, 3);
  const events = driver.callsOf("touch.dispatch").map((call) => call.args as { type: string; points: Array<{ id: number; x: number; y: number }> });
  assert.deepEqual(events.map((event) => event.type), ["touchStart", "touchMove", "touchMove", "touchEnd"]);
  assert.deepEqual(events[0].points.map((point) => point.id), [0, 1]);
  assert.deepEqual(events[1].points.map((point) => point.id), [0, 1]);
  assert.deepEqual(events[3].points, []);
});

test("touch: 缺 up 批次报错，且非法序列被拒绝", () => {
  assert.throws(() => parseTouchActions('[{"down":[{"x":1,"y":2}]}]'), /must end with up/);
  assert.throws(() => parseTouchActions('[{"up":[]}]'), /up before down/);
  assert.throws(() => parseTouchActions('[{"down":[{"x":1,"y":2}]},{"up":[]},{"up":[]}]'), /up before down/);
  assert.throws(
    () => parseTouchActions('[{"down":[{"x":1,"y":2},{"x":3,"y":4}]},{"move":[{"x":2,"y":2}],"steps":2},{"up":[]}]'),
    /must include all/,
  );
});

test("touch: selector 取可视中心；失败路径补 touchCancel", async () => {
  const driver = geometryDriver({ "#target": { x: 40, y: 50 } });
  const ops = runtime(driver);
  await ops.execute("touch", { actions: '[{"down":[{"selector":"#target"}]},{"up":[]}]' });
  const start = driver.callsOf("touch.dispatch")[0]?.args as { points: Array<{ x: number; y: number }> };
  assert.deepEqual([start.points[0].x, start.points[0].y], [40, 50]);

  const failing = geometryDriver({});
  failing.touch.failType = "touchMove";
  const failingOps = runtime(failing);
  await assert.rejects(
    () => failingOps.execute("touch", {
      actions: '[{"down":[{"x":1,"y":1}]},{"move":[{"x":2,"y":2}],"steps":1},{"up":[]}]',
    }),
    /synthetic touchMove failure/,
  );
  assert.equal((failing.callsOf("touch.dispatch").at(-1)?.args as { type: string }).type, "touchCancel");
});

test("touch: 不可见 selector 在派发前报错", async () => {
  const driver = geometryDriver({ "#missing": null });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("touch", { actions: '[{"down":[{"selector":"#missing"}]},{"up":[]}]' }),
    /touch: action #1 not found \(#missing\)/,
  );
  assert.equal(driver.callsOf("touch.dispatch").length, 0);
});

test("tap: 默认触摸（touchStart+touchEnd），--pointer mouse 走鼠标点击", async () => {
  const driver = geometryDriver({ "#target": { x: 12, y: 34 } });
  const ops = runtime(driver);
  const touchResult = (await ops.execute("tap", { selector: "#target" })) as { pointer: string };
  assert.equal(touchResult.pointer, "touch");
  const touchEvents = driver.callsOf("touch.dispatch").map((call) => call.args as { type: string });
  assert.deepEqual(touchEvents.map((event) => event.type), ["touchStart", "touchEnd"]);

  const mouseDriver = geometryDriver({ "#target": { x: 12, y: 34 } });
  const mouseOps = runtime(mouseDriver);
  const mouseResult = (await mouseOps.execute("tap", { selector: "#target", pointer: "mouse" })) as {
    pointer: string;
    steps: number;
  };
  assert.equal(mouseResult.pointer, "mouse");
  assert.equal(mouseResult.steps, 1);
  assert.equal(mouseDriver.callsOf("touch.dispatch").length, 0);
  const mouse = mouseDriver.callsOf("input.mouse").map((call) => call.args as { type: string });
  assert.deepEqual(mouse.map((event) => event.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
});

test("tap --x/--y 坐标模式默认触摸", async () => {
  const driver = geometryDriver({});
  const ops = runtime(driver);
  const result = (await ops.execute("tap", { x: 5, y: 6 })) as { pointer: string };
  assert.equal(result.pointer, "touch");
  const start = driver.callsOf("touch.dispatch")[0]?.args as { points: Array<{ x: number; y: number }> };
  assert.deepEqual([start.points[0].x, start.points[0].y], [5, 6]);
});

test("swipe: 默认 8 步、总时长按 steps 均分", async () => {
  const driver = geometryDriver({});
  const ops = runtime(driver);
  const data = (await ops.execute("swipe", { from: "10,10", to: "10,90", duration: 160 })) as {
    swiped: boolean;
    steps: number;
  };
  assert.equal(data.swiped, true);
  assert.equal(data.steps, 3);
  const events = driver.callsOf("touch.dispatch").map((call) => call.args as { type: string });
  assert.equal(events.filter((event) => event.type === "touchMove").length, 8);
  assert.equal(events.at(-1)?.type, "touchEnd");
});
