import assert from "node:assert/strict";
import test from "node:test";
import { createOps, isOpsCommand } from "./index.js";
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

const visibleCenter = {
  exists: true,
  visible: true,
  center: { x: 10, y: 20 },
  rect: { x: 0, y: 10, width: 20, height: 20 },
};

test("navigate waits for a new document identity and readiness", async () => {
  const driver = new FakeDriver();
  let navigated = false;
  driver.setEvaluate((script) => {
    if (!script.includes("document.readyState")) return null;
    if (!navigated) return { url: "about:blank", timeOrigin: 1, readyState: "complete" };
    return { url: "https://example.com/", timeOrigin: 2, readyState: "complete" };
  });
  const originalNavigate = driver.target().navigate;
  driver.target().navigate = async (url: string) => {
    navigated = true;
    return originalNavigate(url);
  };
  const ops = runtime(driver);
  const data = await ops.execute("navigate", { url: "example.com" });
  assert.equal((data as Record<string, unknown>).url, "http://example.com");
  assert.equal((data as Record<string, unknown>).ready, true);
  assert.equal((data as Record<string, unknown>).navigated, true);
  assert.equal((data as Record<string, unknown>).timedOut, false);
});

test("evaluate returns the script result as transport data", async () => {
  const driver = new FakeDriver({ evaluate: () => ({ sum: 3 }) });
  const ops = runtime(driver);
  const data = await ops.execute("evaluate", { script: "1 + 2" });
  assert.deepEqual(data, { sum: 3 });
});

test("evaluate rejects empty scripts before calling the driver", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("evaluate", { script: "   " }), /script is required/);
  assert.equal(driver.callsOf("evaluate").length, 0);
});

test("screenshot returns base64 png bytes", async () => {
  const driver = new FakeDriver({
    screenshot: () => new Uint8Array([137, 80, 78, 71, 13, 10]),
  });
  const ops = runtime(driver);
  const data = (await ops.execute("screenshot", {})) as Record<string, unknown>;
  assert.equal(data.mime, "image/png");
  assert.equal(String(data.base64).startsWith("iVBORw0K"), true);
});

test("click dispatches move/press/release at the visible center", async () => {
  const driver = new FakeDriver({ evaluate: () => visibleCenter });
  const ops = runtime(driver);
  const data = (await ops.execute("click", { selector: "#btn" })) as Record<string, unknown>;
  assert.equal(data.clicked, true);
  assert.equal(data.x, 10);
  assert.equal(data.y, 20);
  const events = driver.callsOf("input.mouse").map((call) => (call.args as { type: string }).type);
  assert.deepEqual(events, ["mouseMoved", "mousePressed", "mouseReleased"]);
});

test("click refuses to dispatch when the target is invisible", async () => {
  const driver = new FakeDriver({
    evaluate: () => ({ exists: true, visible: false, reason: "outside viewport" }),
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("click", { selector: "#hidden" }),
    /target center not visible \(#hidden\)/,
  );
  assert.equal(driver.callsOf("input.mouse").length, 0);
});

test("visible-text reads body text when no selector is given", async () => {
  const driver = new FakeDriver({ evaluate: () => "hello world" });
  const ops = runtime(driver);
  const data = await ops.execute("visible-text", {});
  assert.deepEqual(data, { text: "hello world" });
});

test("console-logs filters, groups and clears the buffer", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  driver.emitConsole({ level: "log", text: "marker", timestamp: 1, source: "console" });
  driver.emitConsole({ level: "log", text: "marker", timestamp: 2, source: "console" });
  const first = (await ops.execute("console-logs", { limit: 10 })) as Record<string, unknown>;
  assert.equal(first.total, 1);
  assert.equal((first.items as Array<Record<string, unknown>>)[0].count, 2);
  const cleared = (await ops.execute("console-logs", { clear: true })) as Record<string, unknown>;
  assert.equal(cleared.clear, true);
  const after = (await ops.execute("console-logs", {})) as Record<string, unknown>;
  assert.equal(after.total, 0);
});

test("ops surfaces driver errors without pretending success", async () => {
  const driver = new FakeDriver({
    evaluate: () => {
      throw new Error("engine exploded");
    },
  });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("click", { selector: "#x" }), /engine exploded/);
});

test("isOpsCommand accepts P1 commands and rejects unknown names", () => {
  assert.equal(isOpsCommand("navigate"), true);
  assert.equal(isOpsCommand("console-logs"), true);
  assert.equal(isOpsCommand("fill"), true);
  assert.equal(isOpsCommand("drag"), false);
});

test("ops clamps the per-command timeout before calling the driver", async () => {
  const driver = new FakeDriver({ evaluate: () => 1 });
  const ops = runtime(driver);
  await ops.execute("evaluate", { script: "1", timeout: 999_999 });
  await ops.execute("evaluate", { script: "1", timeout: 5 });
  const timeouts = driver.callsOf("evaluate").map((call) => (call.args as { opts: { timeoutMs: number } }).opts.timeoutMs);
  assert.deepEqual(timeouts, [60_000, 100]);
});

test("ops forwards the abort signal and refuses already-canceled commands", async () => {
  const driver = new FakeDriver({ evaluate: () => 1 });
  const ops = runtime(driver);
  const controller = new AbortController();
  await ops.execute("evaluate", { script: "1" }, controller.signal);
  assert.equal((driver.callsOf("evaluate")[0].args as { opts: { signal?: AbortSignal } }).opts.signal, controller.signal);
  controller.abort();
  await assert.rejects(() => ops.execute("evaluate", { script: "1" }, controller.signal), /command canceled/);
  assert.equal(driver.callsOf("evaluate").length, 1, "canceled command must not reach the driver");
});

test("screenshot uses the full element rect to report beyondViewport", async () => {
  const driver = new FakeDriver({
    viewport: { width: 100, height: 100, scrollX: 0, scrollY: 0 },
    evaluate: (script) =>
      script.includes("scrollIntoView")
        ? true
        : {
            exists: true,
            visible: true,
            center: { x: 50, y: 50 },
            rect: { x: 0, y: 0, width: 100, height: 100 },
            fullRect: { x: -10, y: 0, width: 150, height: 100 },
          },
    screenshot: () => new Uint8Array([137]),
  });
  const ops = runtime(driver);
  const data = (await ops.execute("screenshot", { selector: "#big" })) as Record<string, unknown>;
  assert.equal(data.beyondViewport, true);
  const shot = driver.callsOf("screenshot")[0].args as { clip: { width: number }; beyondViewport: boolean };
  assert.equal(shot.beyondViewport, true);
  assert.equal(shot.clip.width, 150);
});

test("screenshot reports beyondViewport false for a fully visible element", async () => {
  const driver = new FakeDriver({
    viewport: { width: 100, height: 100, scrollX: 0, scrollY: 0 },
    evaluate: (script) =>
      script.includes("scrollIntoView")
        ? true
        : {
            exists: true,
            visible: true,
            center: { x: 20, y: 20 },
            rect: { x: 10, y: 10, width: 20, height: 20 },
            fullRect: { x: 10, y: 10, width: 20, height: 20 },
          },
    screenshot: () => new Uint8Array([137]),
  });
  const ops = runtime(driver);
  const data = (await ops.execute("screenshot", { selector: "#small" })) as Record<string, unknown>;
  assert.equal(data.beyondViewport, false);
});
