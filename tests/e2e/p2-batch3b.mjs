#!/usr/bin/env node
/**
 * P2 第三批 B E2E：批注 / 面板 / 覆盖层记录闭环。
 *
 * 覆盖：进入批注 → 覆盖层命中元素 → 面板出现草稿记录 → 改备注 →
 *       单条删除（只删未发送）→ 清空未发送（真实宿主面板 UI：二次确认 + 超时复位）→
 *       发送只标记未发送并进入 drain 队列 → 截图裁剪图写回记录 →
 *       list_records（/api/annotate/records）仍能读到已发送记录与截图 base64。
 *
 * 面板 UI 由 frontend 真实页面（宿主壳内 index.js / overlay.js）渲染；清空二次确认/推送刷新用 CDP 连宿主
 * target 真实驱动（独立调试端口，仅测试用）。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const fixtures = join(here, "fixtures");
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

async function post(baseUrl, token, path, body, timeoutMs = 30_000) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await response.json();
  if (!json.success) throw new Error(`${path} failed: ${json.error || "unknown error"} (HTTP ${response.status})`);
  return json.data;
}

async function postFail(baseUrl, token, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(10_000),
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

function id(record) {
  return record && typeof record.index === "number" ? record.index : -1;
}

/**
 * 用 CDP 连宿主页（bt-ui://app），直接驱动真实面板 UI。
 *
 * 宿主页不是 guest，拿不到 `/api/evaluate`；E2E 用 `--remote-debugging-port`
 * 连宿主 target 执行 `Runtime.evaluate`，只做「读 DOM / 点按钮」这类 UI 驱动。
 */
function connectHostUi(debugPort) {
  const endpoint = `http://127.0.0.1:${debugPort}`;
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let socket = null;
  let seq = 0;
  const pending = new Map();

  async function hostTarget() {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      try {
        const list = await (await fetch(`${endpoint}/json/list`)).json();
        const target = list.find((item) => item.url.replace(/\/$/, "") === "bt-ui://app");
        if (target) return target;
      } catch {
        // 调试端口还没就绪。
      }
      await sleepMs(200);
    }
    throw new Error("host UI target is not available");
  }

  async function connect() {
    const target = await hostTarget();
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      const resolve = pending.get(message.id);
      if (!resolve) return;
      pending.delete(message.id);
      resolve(message);
    });
  }

  function evaluate(expression) {
    return new Promise((resolve, reject) => {
      if (!socket) return reject(new Error("host UI is not connected"));
      const messageId = ++seq;
      pending.set(messageId, (message) => {
        const exception = message.result?.exceptionDetails;
        if (exception) {
          reject(new Error(exception.exception?.description || exception.text || "host evaluate failed"));
          return;
        }
        resolve(message.result?.result?.value);
      });
      socket.send(
        JSON.stringify({
          id: messageId,
          method: "Runtime.evaluate",
          params: { expression, returnByValue: true, awaitPromise: true },
        }),
      );
    });
  }

  async function waitFor(expression, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleepMs(100);
    }
    throw new Error(`timed out waiting for host UI: ${label}`);
  }

  return {
    connect,
    evaluate,
    waitFor,
    close: () => socket?.close(),
  };
}

/** 一个最小合法 PNG（1x1 透明），用于验证裁剪图写回记录。 */
const CROP_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** 另一张 1x1 PNG（1x1 红色），用于验证「只换图、备注不变」也能刷新面板缩略图。 */
const CROP_PNG_BASE64_RED =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function main() {
  const build = spawnSync(process.execPath, [join(root, "electron", "build.mjs")], { stdio: "inherit", cwd: root });
  if (build.status !== 0) throw new Error("electron build failed");

  const electronPath = require("electron");
  if (typeof electronPath !== "string") throw new Error("electron binary path is unavailable");

  const fixtureServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/p2-annotate.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(fixtures, "p2-annotate.html")));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  const fixturePort = await listen(fixtureServer);
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/p2-annotate.html`;
  const port = await freePort();
  const debugPort = await freePort();
  const token = `p2-batch3b-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p2b3b-userdata-"));
  const baseUrl = `http://127.0.0.1:${port}`;

  let stdout = "";
  let stderr = "";
  const child = spawn(
    electronPath,
    [
      mainBundle,
      "--port",
      String(port),
      "--token",
      token,
      "--user-data-dir",
      userDataDir,
      "--title",
      "p2-batch3b",
      `--remote-debugging-port=${debugPort}`,
    ],
    {
      cwd: root,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  const api = (path, body, timeoutMs) => post(baseUrl, token, path, body, timeoutMs);
  const apiFail = (path, body) => postFail(baseUrl, token, path, body);
  const hostUi = connectHostUi(debugPort);

  try {
    await waitFor(
      async () => {
        const status = await api("/api/status", {}).catch(() => null);
        return status && status.open && status.ready ? status : null;
      },
      30_000,
      "instance ready",
    );
    await hostUi.connect();
    await api("/api/navigate", { url: fixtureUrl });
    await waitFor(
      async () => (await api("/api/evaluate", { script: "location.pathname" })) === "/p2-annotate.html",
      10_000,
      "fixture loaded",
    );

    // ---- 进入批注模式 ----
    const toggled = await api("/api/annotate/toggle", {});
    check(toggled.annotate === true, "annotate/to toggle enters annotate mode");
    const state = await api("/api/annotate/state", {});
    check(state.annotate === true && state.shot === false, "annotate state is annotate-only");
    const overlayState = await api("/api/overlay/state", {});
    check(overlayState.annotate === true, "overlay/state mirrors annotate mode");

    // ---- 悬停命中 + 点击生成草稿记录 ----
    // 覆盖层是 fixed 全窗口，而命中测试吃页面坐标：宿主坐标必须减去 #guest 偏移。
    // 这里在宿主页真实派发 mousemove，断言「点击位置」与「高亮框」严格对应。
    const guestTop = await hostUi.evaluate("document.getElementById('guest').getBoundingClientRect().top");
    const guestLeft = await hostUi.evaluate("document.getElementById('guest').getBoundingClientRect().left");
    check(guestTop > 0, `#guest has a non-zero top offset (${guestTop})`);
    // 模式推送是异步的：先等覆盖层真正激活，再派发鼠标事件（否则这次 move 会被丢掉）。
    await hostUi.waitFor(
      "document.getElementById('bt-overlay')?.classList.contains('active') === true",
      "host overlay activates in annotate mode",
    );
    await hostUi.evaluate(
      `window.dispatchEvent(new MouseEvent('mousemove', { clientX: ${guestLeft} + 80, clientY: ${guestTop} + 80 }))`,
    );
    await hostUi.waitFor(
      "typeof window.btHost?.lastHighlight === 'function' && window.btHost.lastHighlight() !== null",
      "host annotate highlight is drawn on hover",
    );
    const highlight = await hostUi.evaluate("window.btHost.lastHighlight()");
    check(
      Math.abs(highlight.left - (guestLeft + 40)) <= 1 && Math.abs(highlight.top - (guestTop + 40)) <= 1,
      `highlight rect includes the guest offset: ${JSON.stringify(highlight)} vs guest ${guestLeft}/${guestTop}`,
    );
    check(
      Math.abs(highlight.width - 200) <= 1 && Math.abs(highlight.height - 100) <= 1,
      `highlight rect matches the page element size: ${JSON.stringify(highlight)}`,
    );
    // 页面坐标命中测试仍返回 #target（证明发给 /api/overlay/notify 的是换算后的坐标）。
    const hover = await api("/api/overlay/notify", { type: "move", x: 80, y: 80 });
    check(hover.hit && /#target$/.test(hover.hit.selector), `move hit-tests #target: ${JSON.stringify(hover.hit)}`);
    const firstClick = await api("/api/overlay/notify", { type: "click", x: 80, y: 80 });
    check(id(firstClick.record) === 1 && /#target$/.test(firstClick.record.selector), "click creates record #1");
    check(firstClick.record.note === "", "the first record starts with an empty note");

    // ---- 面板出现记录 + 改备注 ----
    const panel = await api("/api/panel/state", {});
    check(Array.isArray(panel.records) && panel.records.length === 1, "panel state lists the unsent record");
    check(panel.modes.annotate === true, "panel state carries the annotate mode");
    // 主进程推送 → 宿主面板渲染（事件驱动，不轮询）。
    await hostUi.waitFor("document.querySelectorAll('.rec').length === 1", "host panel renders the first record");
    check(
      (await hostUi.evaluate("document.getElementById('records-count')?.textContent")) === "1",
      "host panel count reflects the record list",
    );
    await api("/api/annotate/note", { index: 1, note: "first note" });
    let listed = await api("/api/annotate/records", {});
    check(listed[0].note === "first note", "annotate/note updates the record note");

    // ---- 单条删除：只删未发送 ----
    await api("/api/overlay/notify", { type: "click", x: 380, y: 80 });
    listed = await api("/api/annotate/records", {});
    check(listed.length === 2 && id(listed[1]) === 2, "second click appends record #2");
    await api("/api/annotate/delete", { index: 1 });
    listed = await api("/api/annotate/records", {});
    check(listed.length === 1 && id(listed[0]) === 2, "delete removes only the selected unsent record");
    await hostUi.waitFor("document.querySelectorAll('.rec').length === 1", "host panel drops the deleted record");
    const deleteMissing = await apiFail("/api/annotate/delete", { index: 99 });
    check(/record #99 not found/.test(deleteMissing), `delete reports a missing record: ${deleteMissing}`);

    // ---- 清空：真实面板 UI 二次确认（点一次变「确认清空？」，再点才执行）----
    await api("/api/overlay/notify", { type: "click", x: 80, y: 80 });
    await hostUi.waitFor("document.querySelectorAll('.rec').length === 2", "host panel shows both records");
    const CLEAR = "document.getElementById('btn-clear-records')";
    check((await hostUi.evaluate(`${CLEAR}.textContent`)) === "清空", "clear button starts with the plain label");
    await hostUi.evaluate(`${CLEAR}.click()`);
    check(
      (await hostUi.evaluate(`${CLEAR}.textContent`)) === "确认清空？",
      "the first click only arms the confirmation",
    );
    check((await api("/api/annotate/records", {})).length === 2, "arming the confirmation deletes nothing");
    // 3 秒窗口过期后复位（确认态不残留）。
    await new Promise((resolve) => setTimeout(resolve, 3200));
    check((await hostUi.evaluate(`${CLEAR}.textContent`)) === "清空", "the confirmation resets after 3 seconds");
    // 复位后再点一次仍只进入确认态，第二次点击才执行清空。
    await hostUi.evaluate(`${CLEAR}.click()`);
    check(
      (await hostUi.evaluate(`${CLEAR}.textContent`)) === "确认清空？",
      "the re-armed button waits for the second click",
    );
    await hostUi.evaluate(`${CLEAR}.click()`);
    // 清空走 HTTP，异步落地：等宿主面板自己变空，再核对服务端记录。
    await hostUi.waitFor("document.querySelectorAll('.rec').length === 0", "host panel is empty after clear");
    listed = await api("/api/annotate/records", {});
    check(listed.length === 0, "the second click inside the window clears the unsent records");

    // ---- 发送只包含未发送记录 ----
    const sendFirst = await api("/api/overlay/notify", { type: "click", x: 80, y: 80 });
    const firstSentId = id(sendFirst.record);
    check(firstSentId === 1, "index restarts from 1 after the record table is empty");
    const send1 = await api("/api/annotate/send", {});
    check(send1.count === 1, "send marks only the unsent record");
    const consumed1 = await api("/api/annotate/consume-sent", {});
    check(consumed1.records.length === 1 && id(consumed1.records[0]) === firstSentId,
      "consume-sent receives only the unsent batch");
    check(consumed1.records[0].note === "" && /#target$/.test(consumed1.records[0].selector),
      "sent payload carries the record snapshot fields");

    const second = await api("/api/overlay/notify", { type: "click", x: 380, y: 80 });
    const secondSentId = id(second.record);
    const send2 = await api("/api/annotate/send", {});
    check(send2.count === 1, "a later send does not resend already-sent records");
    const consumed2 = await api("/api/annotate/consume-sent", {});
    check(consumed2.records.length === 1 && id(consumed2.records[0]) === secondSentId,
      `consume-sent payload contains only the new unsent record: ${JSON.stringify(consumed2.records)}`);

    // ---- list_records 口径：发送后仍可读到 sent 记录 ----
    listed = await api("/api/annotate/records", {});
    const sentRecord = listed.find((item) => item.index === firstSentId);
    check(sentRecord && sentRecord.sent === true, "list_records reports sent=true for delivered records");
    check(listed.every((item) => item.sent === true), "all records are marked sent after send");
    const deleteSent = await apiFail("/api/annotate/delete", { index: firstSentId });
    check(new RegExp(`record #${firstSentId} already sent`).test(deleteSent),
      `deleting a sent record is rejected: ${deleteSent}`);

    // ---- 截图记录：base64 只存内存，includeImages 才返回 ----
    const shot = await api("/api/overlay/notify", { type: "shot-full", note: "shot note" }, 30_000);
    check(id(shot.record) > secondSentId && shot.record.type === "screenshot", "shot-full appends a screenshot record");
    const withoutImages = await api("/api/annotate/records", {});
    const shotMeta = withoutImages.find((item) => item.index === id(shot.record));
    check(shotMeta && shotMeta.hasImage === true && shotMeta.image === undefined,
      "list_records omits base64 unless includeImages is requested");
    const withImages = await api("/api/annotate/records", { includeImages: true });
    const shotFull = withImages.find((item) => item.index === id(shot.record));
    check(shotFull && typeof shotFull.image === "string" && shotFull.image.startsWith("iVBOR"),
      "includeImages returns the PNG base64 kept in memory");

    // ---- shot-save：裁剪后的 image 真正写回记录（不是只改备注）----
    const saved = await api("/api/overlay/notify", {
      type: "shot-save",
      index: id(shot.record),
      note: "cropped note",
      image: CROP_PNG_BASE64,
    });
    check(saved.updated === true && saved.imageUpdated === true, `shot-save reports the image write-back: ${JSON.stringify(saved)}`);
    const afterSave = (await api("/api/annotate/records", { includeImages: true }))
      .find((item) => item.index === id(shot.record));
    check(afterSave?.note === "cropped note", "shot-save updates the screenshot note");
    check(afterSave?.image === CROP_PNG_BASE64, "shot-save writes the cropped image back into the record");
    // 缺省 image（整图）不得清掉已存的裁剪图。
    await api("/api/overlay/notify", { type: "shot-save", index: id(shot.record), note: "keep image" });
    const keptImage = (await api("/api/annotate/records", { includeImages: true }))
      .find((item) => item.index === id(shot.record));
    check(keptImage?.image === CROP_PNG_BASE64, "shot-save without a crop keeps the existing image");

    // 只改图、备注不变：面板缩略图必须刷新（记录签名包含 image，不能只看 index/type/note）。
    const shotRow = `document.querySelector('.rec[data-index="${id(shot.record)}"] .rec-thumb')`;
    await hostUi.waitFor(`${shotRow} !== null`, "host panel renders the screenshot thumbnail");
    await hostUi.waitFor(
      `String(${shotRow}?.getAttribute('src')).includes(${JSON.stringify(CROP_PNG_BASE64)})`,
      "host panel thumbnail shows the cropped image",
    );
    check(
      String(await hostUi.evaluate(`${shotRow}?.getAttribute('src')`)).includes(CROP_PNG_BASE64),
      "host panel thumbnail shows the cropped image",
    );
    await api("/api/overlay/notify", {
      type: "shot-save",
      index: id(shot.record),
      note: "keep image",
      image: CROP_PNG_BASE64_RED,
    });
    await hostUi.waitFor(
      `String(${shotRow}?.getAttribute('src')).includes(${JSON.stringify(CROP_PNG_BASE64_RED)})`,
      "host panel thumbnail refreshes when only the image changes",
    );
    check(
      String(await hostUi.evaluate(`${shotRow}?.getAttribute('src')`)).includes(CROP_PNG_BASE64_RED),
      "image-only shot-save pushes a records-changed event",
    );
    // 还原裁剪图，保持后续断言口径。
    await api("/api/overlay/notify", { type: "shot-save", index: id(shot.record), note: "keep image", image: CROP_PNG_BASE64 });
    const badImage = await apiFail("/api/overlay/notify", { type: "shot-save", index: 999, note: "x" });
    check(/record #999 not found/.test(badImage), `shot-save on a missing record fails clearly: ${badImage}`);

    // ---- 宿主截图选区：框选 → 裁剪 → 预览 → 写回记录（真实 UI 可达）----
    const indexesBefore = new Set((await api("/api/annotate/records", {})).map((item) => item.index));
    // annotate 模式此前已让覆盖层 active，仅看 active 无法区分是否已切到 shot；
    // 先登记监听、等 shot 模式真正推送到宿主（此时 hostShot 已 setActive(true)），再派发拖拽。
    await hostUi.evaluate(`(() => {
      window.__btShotActive = false;
      void window.bt.listen('annotate-state', (event) => {
        const payload = event && event.payload;
        if (payload && payload.annotate === false && payload.shot === true) window.__btShotActive = true;
      });
      return true;
    })()`);
    await api("/api/overlay/mode", { mode: "shot" });
    await hostUi.waitFor(
      "document.getElementById('bt-overlay')?.classList.contains('active') === true" +
        " && document.getElementById('bt-overlay')?.getAttribute('data-mode') === 'shot'" +
        " && window.__btShotActive === true",
      "host overlay activates in shot mode",
    );
    const drag = (fromX, fromY, toX, toY) =>
      hostUi.evaluate(`(() => {
        const fire = (type, x, y) => window.dispatchEvent(
          new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, button: 0 }),
        );
        fire('mousedown', ${fromX}, ${fromY});
        fire('mousemove', ${toX}, ${toY});
        fire('mouseup', ${toX}, ${toY});
        return true;
      })()`);
    await drag(guestLeft + 40, guestTop + 40, guestLeft + 240, guestTop + 140);
    // 1.x 语义：框选后双击选区确认截图（overlay.ts 的 dblclick → shot-select）。
    await hostUi.evaluate(
      `window.dispatchEvent(new MouseEvent('dblclick', { clientX: ${guestLeft} + 140, clientY: ${guestTop} + 90, bubbles: true, button: 0 }))`,
    );
    await hostUi.waitFor(
      "document.getElementById('shot-preview')?.classList.contains('show') === true",
      "host shot preview opens after a drag",
    );
    const previewImg = await hostUi.evaluate(
      "document.getElementById('shot-img')?.getAttribute('src') || ''",
    );
    check(String(previewImg).startsWith("data:image/png;base64,iVBOR"), "shot preview shows the cropped PNG");
    const previewRecord = (await api("/api/annotate/records", {}))
      .filter((item) => !indexesBefore.has(item.index))
      .find((item) => item.type === "screenshot");
    check(previewRecord !== undefined, "host drag creates a screenshot record through shot-select");
    await hostUi.evaluate(`(() => {
      const box = document.getElementById('shot-preview');
      box.querySelector('#shot-note').value = 'host shot note';
      box.querySelector('#shot-save').click();
      return true;
    })()`);
    await hostUi.waitFor(
      "document.getElementById('shot-preview')?.classList.contains('show') === false",
      "shot preview closes after save",
    );
    const savedShot = (await api("/api/annotate/records", {})).find((item) => item.index === previewRecord.index);
    check(savedShot?.note === "host shot note", "host shot save writes the note back to the record");
    await api("/api/overlay/mode", { mode: "none" });

    // ---- 事件契约：bt.listen 回调收到 `{ payload }`（theme-changed 直接验证）----
    await hostUi.evaluate(`(() => {
      window.__btThemeSeen = 'unset';
      void window.bt.listen('theme-changed', (event) => {
        window.__btThemeSeen = event && Object.prototype.hasOwnProperty.call(event, 'payload')
          ? String(event.payload)
          : 'missing-payload';
      });
      return true;
    })()`);
    await hostUi.evaluate("window.bt.invoke('panel_set_theme', { theme: 'dark' })");
    await hostUi.waitFor("window.__btThemeSeen === 'dark'", "theme-changed delivers { payload } to listeners");

    // ---- transport body 上限：整屏 PNG base64 级别的请求体必须能通过 ----
    const bigImage = `iVBOR${"A".repeat(3 * 1024 * 1024)}`;
    const bigSaved = await api(
      "/api/overlay/notify",
      { type: "shot-save", index: id(shot.record), note: "big image", image: bigImage },
      30_000,
    );
    check(bigSaved.imageUpdated === true, "shot-save accepts a multi-megabyte base64 body (>1MB)");

    // ---- 退出批注模式 ----
    const canceled = await api("/api/overlay/notify", { type: "right" });
    check(canceled.state.annotate === false, "right-click / cancel exits annotate mode");
    const off = await api("/api/overlay/mode", { mode: "none" });
    check(off.annotate === false && off.shot === false, "overlay/mode none clears both modes");

    // ---- panel_open_download_dir：2.0 真实实现（不再是「不支持」）----
    const openDirError = await hostUi.evaluate(
      "window.bt.invoke('panel_open_download_dir', { path: 'relative/dir' }).then(() => 'opened').catch((e) => String(e))",
    );
    check(/absolute path/.test(String(openDirError)), `panel_open_download_dir validates the path: ${openDirError}`);
    check(!/not supported/.test(String(openDirError)), "panel_open_download_dir is implemented in 2.0");
  } catch (error) {
    process.stderr.write(`\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`);
    throw error;
  } finally {
    fixtureServer.close();
    hostUi.close();
    killByPid(child);
    if (!keepTemp) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
  }

  console.log(`p2-batch3b: ${assertions} assertions passed`);
}

main().catch((error) => {
  console.error(`p2-batch3b failed: ${error?.stack || error}`);
  process.exit(1);
});
