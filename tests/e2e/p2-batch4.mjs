#!/usr/bin/env node
/**
 * P2 第四批 E2E：drag / touch / tap / swipe。
 *
 * 覆盖：
 * - 鼠标拦截式 HTML5 DnD（dragstart/drop + dragover）
 * - `drag --actions`（press → scroll → wait → release）
 * - 不可见目标报错（在发鼠标事件前）
 * - `tap` 默认触摸与 `--pointer mouse`
 * - `swipe` 驱动容器 scrollTop
 * - `drag --pointer touch` 排序
 * - `touch` 缺 up 批次报错且后续触摸仍可用（无残留）
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const dragFixture = join(here, "fixtures", "p2-drag.html");
const touchFixture = join(here, "fixtures", "p2-touch.html");
const mainBundle = join(root, "electron", "dist", "main.cjs");
const keepTemp = process.argv.includes("--keep");

let assertions = 0;
function check(condition, message) {
  assert.ok(condition, message);
  assertions += 1;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server.address().port);
    });
  });
}

function freePort() {
  const server = createServer();
  return listen(server).then((port) => new Promise((resolve) => server.close(() => resolve(port))));
}

async function post(baseUrl, token, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await response.json();
  if (!json.success) throw new Error(`${path} failed: ${json.error || "unknown error"} (HTTP ${response.status})`);
  return json.data;
}

/** 期待业务失败：返回包络 error 文本。 */
async function postFail(baseUrl, token, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await response.json();
  check(json.success === false, `${path} must fail`);
  return String(json.error || "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

function killByPid(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  child.kill("SIGTERM");
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 1500).unref?.();
}

async function main() {
  const build = spawnSync(process.execPath, [join(root, "electron", "build.mjs")], { stdio: "inherit", cwd: root });
  if (build.status !== 0) throw new Error("electron build failed");

  const electronPath = require("electron");
  if (typeof electronPath !== "string") throw new Error("electron binary path is unavailable");

  const fixtureServer = createServer((req, res) => {
    const map = {
      "/p2-drag.html": dragFixture,
      "/p2-touch.html": touchFixture,
    };
    const file = map[req.url];
    if (file) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(file));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  const fixturePort = await listen(fixtureServer);
  const dragUrl = `http://127.0.0.1:${fixturePort}/p2-drag.html`;
  const touchUrl = `http://127.0.0.1:${fixturePort}/p2-touch.html`;
  const port = await freePort();
  const token = `p2-batch4-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p2-batch4-"));
  const baseUrl = `http://127.0.0.1:${port}`;

  let stdout = "";
  let stderr = "";
  const child = spawn(
    electronPath,
    [mainBundle, "--port", String(port), "--token", token, "--user-data-dir", userDataDir, "--title", "p2-batch4"],
    {
      cwd: root,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });

  async function evaluate(script) {
    return post(baseUrl, token, "/api/evaluate", { script });
  }

  try {
    await waitFor(
      async () => {
        const status = await post(baseUrl, token, "/api/status", {}).catch(() => null);
        return status && status.open && status.ready ? status : null;
      },
      30_000,
      "instance ready",
    );

    // ---------- 鼠标 DnD ----------
    await post(baseUrl, token, "/api/navigate", { url: dragUrl });
    await evaluate("window.__events = []; window.__overCount = 0; document.getElementById('dropped').textContent = '-'; null");

    const mouseDrag = await post(baseUrl, token, "/api/drag", {
      sourceSelector: "#item-a",
      targetSelector: "#drop-zone",
    });
    check(mouseDrag.dragged === true && mouseDrag.steps === 8, "mouse drag reports dragged/steps");
    const events = await evaluate("window.__events");
    check(Array.isArray(events) && events.includes("dragstart:a"), `dragstart observed: ${JSON.stringify(events)}`);
    check(events.includes("dragend:a"), "dragend observed");
    check(events.includes("drop:a"), `drop observed: ${JSON.stringify(events)}`);
    check((await evaluate("document.getElementById('dropped').textContent")) === "a", "drop target received the item id");
    check((await evaluate("window.__overCount")) > 0, "dragover reached the drop target");

    // ---------- 批次 press → scroll → wait → release ----------
    await evaluate("window.__events = []; window.__overCount = 0; document.getElementById('dropped').textContent = '-'; null");
    const batch = await post(baseUrl, token, "/api/drag", {
      actions:
        '[{"press":{"selector":"#item-b"}},{"scroll":{"selector":"#drag-list","dy":120}},{"wait":{"ms":50}},{"release":{"selector":"#drop-zone"}}]',
    });
    check(batch.dragged === true && batch.steps === 4, "drag --actions reports 4 steps");
    const batchEvents = await evaluate("window.__events");
    check(batchEvents.includes("dragstart:b"), `batch dragstart observed: ${JSON.stringify(batchEvents)}`);
    check(batchEvents.includes("drop:b"), `batch drop observed: ${JSON.stringify(batchEvents)}`);
    check((await evaluate("document.getElementById('dropped').textContent")) === "b", "batch drop target received item b");
    check((await evaluate("document.getElementById('drag-list').scrollTop")) > 0, "batch scroll moved the container");

    // ---------- 不可见目标 ----------
    const hidden = await postFail(baseUrl, token, "/api/drag", {
      sourceSelector: "#item-c",
      targetSelector: "#hidden-source",
    });
    check(/center not visible|not found/.test(hidden), `invisible target fails before input: ${hidden}`);

    // ---------- 触摸 / tap / swipe ----------
    await post(baseUrl, token, "/api/navigate", { url: touchUrl });

    const tapTouch = await post(baseUrl, token, "/api/tap", { selector: "#tap-zone" });
    check(tapTouch.pointer === "touch" && tapTouch.steps === 2, "tap defaults to touch (down+up)");
    check((await evaluate("document.getElementById('touch-starts').textContent")) === "1", "touch tap fired touchstart");
    check((await evaluate("document.getElementById('touch-ends').textContent")) === "1", "touch tap fired touchend");

    const tapMouse = await post(baseUrl, token, "/api/tap", { selector: "#tap-zone", pointer: "mouse" });
    check(tapMouse.pointer === "mouse" && tapMouse.steps === 1, "tap --pointer mouse reports mouse");
    check((await evaluate("document.getElementById('clicks').textContent")) === "1", "mouse tap fired click");

    const missingUp = await postFail(baseUrl, token, "/api/touch", {
      actions: '[{"down":[{"x":20,"y":20}]}]',
    });
    check(/must end with up/.test(missingUp), `touch missing up fails: ${missingUp}`);
    await post(baseUrl, token, "/api/tap", { selector: "#tap-zone" });
    check((await evaluate("document.getElementById('touch-starts').textContent")) === "2",
      "a later tap still works after the rejected batch (no residual touch)");

    const rect = await evaluate(
      "(() => { const r = document.getElementById('swipe-container').getBoundingClientRect(); return { x: r.left + r.width / 2, top: r.top, bottom: r.bottom }; })()",
    );
    const swipe = await post(baseUrl, token, "/api/swipe", {
      from: `${rect.x},${rect.bottom - 20}`,
      to: `${rect.x},${rect.top + 20}`,
      steps: 12,
      duration: 240,
    });
    check(swipe.swiped === true && swipe.steps === 3, "swipe reports swiped");
    await sleep(350);
    const scrollTop = await evaluate("document.getElementById('swipe-container').scrollTop");
    check(scrollTop > 0, `swipe scrolled the container (scrollTop=${scrollTop})`);

    // ---------- drag --pointer touch 排序 ----------
    const beforeOrder = await evaluate("document.getElementById('order').textContent");
    const centers = await evaluate(
      "(() => { const a = document.getElementById('touch-item-a').getBoundingClientRect(); const c = document.getElementById('touch-item-c').getBoundingClientRect(); return { ax: a.left + a.width / 2, ay: a.top + a.height / 2, cx: c.left + c.width / 2, cy: c.top + c.height / 2 }; })()",
    );
    const touchDrag = await post(baseUrl, token, "/api/drag", {
      sourcePoint: `${centers.ax},${centers.ay}`,
      targetPoint: `${centers.cx},${centers.cy}`,
      pointer: "touch",
    });
    check(touchDrag.dragged === true && touchDrag.steps === 8, "drag --pointer touch reports dragged/steps");
    const afterOrder = await evaluate("document.getElementById('order').textContent");
    check(beforeOrder === "a,b,c", `initial order is a,b,c (got ${beforeOrder})`);
    check(afterOrder !== beforeOrder, `touch drag reordered items (before=${beforeOrder}, after=${afterOrder})`);
    check(afterOrder.split(",").sort().join(",") === "a,b,c", "touch drag kept all items");
  } catch (error) {
    process.stderr.write(`\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`);
    throw error;
  } finally {
    fixtureServer.close();
    killByPid(child);
    await waitForExit(child, 5000);
    if (!keepTemp) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
  }

  console.log(`p2-batch4: ${assertions} assertions passed`);
}

main().catch((error) => {
  console.error(`p2-batch4 failed: ${error?.stack || error}`);
  process.exit(1);
});
