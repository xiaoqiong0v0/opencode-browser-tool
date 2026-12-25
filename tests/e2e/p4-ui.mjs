#!/usr/bin/env node
/**
 * P4 宿主 UI E2E：真实 Electron 实例（独立端口 + user-data-dir）+ CDP 连宿主页，
 * 验证 frontend 真实 UI 已接入宿主壳：
 * - 窗口标题用 --title；工具栏按钮存在且真实鼠标可点（标签/导航/批注/截图/下载/面板）
 * - 地址栏随 /api/navigate 更新，并支持输入回车导航
 * - 后退/前进/刷新按钮可用
 * - 面板可开合（工具栏按钮 / 面板关闭按钮），下载视图可切换
 * - 主题切换生效（html[data-theme] + 工具栏实际配色）
 * - 批注模式：工具栏进入 → 覆盖层 active → 点击页面生成记录 → Escape 退出
 * - 截图按钮生成 screenshot 记录；新建标签按钮增加标签
 * - 标签过多时折叠为展开箭头：下拉列出全部标签、激活高亮、点选切换并收起、Esc/点外部收起、不溢出时箭头隐藏
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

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

async function post(baseUrl, token, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await response.json();
  if (!json.success) throw new Error(`${path} failed: ${json.error || "unknown error"} (HTTP ${response.status})`);
  return json.data;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 解码 8-bit RGB/RGBA 非隔行 PNG，返回中心像素（含 alpha）。 */
function centerPixelFromPng(base64) {
  const buffer = Buffer.from(base64, "base64");
  if (buffer.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`unsupported PNG format: bitDepth=${bitDepth} colorType=${colorType}`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  const pixels = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos++];
    const rowStart = y * stride;
    const prevStart = rowStart - stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[pos++];
      const left = x >= channels ? pixels[rowStart + x - channels] : 0;
      const up = y > 0 ? pixels[prevStart + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[prevStart + x - channels] : 0;
      let out;
      if (filter === 0) out = value;
      else if (filter === 1) out = value + left;
      else if (filter === 2) out = value + up;
      else if (filter === 3) out = value + ((left + up) >> 1);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        out = value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      } else {
        throw new Error(`unsupported PNG filter: ${filter}`);
      }
      pixels[rowStart + x] = out & 0xff;
    }
  }
  const idx = (height >> 1) * stride + (width >> 1) * channels;
  return {
    r: pixels[idx],
    g: pixels[idx + 1],
    b: pixels[idx + 2],
    a: channels === 4 ? pixels[idx + 3] : 255,
    width,
    height,
  };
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

/** CDP 连宿主页（bt-ui://app）：Runtime.evaluate + Input.dispatchMouseEvent。 */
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
        // 调试端口尚未就绪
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

  function send(method, params) {
    return new Promise((resolve, reject) => {
      if (!socket) return reject(new Error("host UI is not connected"));
      const messageId = ++seq;
      pending.set(messageId, (message) => {
        if (message.error) {
          reject(new Error(message.error.message || `${method} failed`));
          return;
        }
        resolve(message.result);
      });
      socket.send(JSON.stringify({ id: messageId, method, params }));
    });
  }

  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const exception = result?.exceptionDetails;
    if (exception) {
      throw new Error(exception.exception?.description || exception.text || "host evaluate failed");
    }
    return result?.result?.value;
  }

  async function waitForExpression(expression, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleepMs(100);
    }
    throw new Error(`timed out waiting for host UI: ${label}`);
  }

  /** 真实鼠标点击宿主 DOM 元素中心（验证按钮可点、未被遮挡）。 */
  async function clickSelector(selector, label = selector) {
    await waitForExpression(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })()`,
      label,
    );
    const rect = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    if (!rect) throw new Error(`element not found for click: ${selector}`);
    await clickAt(rect.x, rect.y);
  }

  async function clickAt(x, y) {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  }

  return {
    connect,
    send,
    evaluate,
    waitFor: waitForExpression,
    clickSelector,
    clickAt,
    close: () => socket?.close(),
  };
}

async function main() {
  const build = spawnSync(process.execPath, [join(root, "electron", "build.mjs")], { stdio: "inherit", cwd: root });
  if (build.status !== 0) throw new Error("electron build failed");

  const electronPath = require("electron");
  if (typeof electronPath !== "string") throw new Error("electron binary path is unavailable");

  const fixtureServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const map = {
      "/p4-a.html": join(fixtures, "p2-annotate.html"),
      "/p4-b.html": join(fixtures, "p1.html"),
      "/p4-download.html": join(fixtures, "p2-download.html"),
    };
    const file = map[url.pathname];
    if (file) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(file));
      return;
    }
    if (url.pathname === "/file.bin") {
      const payload = Buffer.alloc(64 * 1024, 7);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(payload.length),
        "Content-Disposition": 'attachment; filename="p4-file.bin"',
      });
      res.end(payload);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  const fixturePort = await listen(fixtureServer);
  const urlA = `http://127.0.0.1:${fixturePort}/p4-a.html`;
  const urlB = `http://127.0.0.1:${fixturePort}/p4-b.html`;
  const port = await freePort();
  const debugPort = await freePort();
  const token = `p4-ui-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p4-ui-userdata-"));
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
      "p4-ui",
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

  const api = (path, body) => post(baseUrl, token, path, body);
  const hostUi = connectHostUi(debugPort);

  try {
    const status = await waitFor(
      async () => {
        const data = await api("/api/status", {}).catch(() => null);
        return data && data.open && data.ready ? data : null;
      },
      30_000,
      "instance ready",
    );
    check(status.title === "p4-ui", `window title uses --title: ${status.title}`);

    await hostUi.connect();

    // ---- 工具栏真实 UI 已渲染，按钮齐全 ----
    await hostUi.waitFor("document.querySelectorAll('#tabs .tab').length === 1", "toolbar tab chip renders");
    const required = [
      "btn-back", "btn-forward", "btn-reload", "btn-add", "addr", "addr-clear",
      "btn-annotate", "btn-shot", "btn-downloads", "dl-badge", "btn-panel",
      "win-min", "win-max", "win-close", "records", "btn-clear-records", "records-count",
    ];
    const missing = await hostUi.evaluate(
      `(${JSON.stringify(required)}).filter((id) => !document.getElementById(id))`,
    );
    check(Array.isArray(missing) && missing.length === 0, `toolbar/panel controls exist: missing=${JSON.stringify(missing)}`);
    check(
      (await hostUi.evaluate("typeof window.bt?.invoke === 'function' && typeof window.bt?.listen === 'function'")) === true,
      "window.bt bridge is injected into the host page",
    );
    check(
      (await hostUi.evaluate("!!document.querySelector('#bt-toolbar svg')")) === true,
      "lucide icons are rendered in the toolbar",
    );

    // ---- 无系统标题栏：win-btns 可见 + 窗口外框无原生标题栏高度 ----
    const frameInfo = await hostUi.evaluate(`(() => {
      const box = document.getElementById('win-btns');
      const style = getComputedStyle(box);
      const rect = box.getBoundingClientRect();
      return {
        display: style.display,
        w: rect.width,
        h: rect.height,
        outerH: window.outerHeight,
        innerH: window.innerHeight,
      };
    })()`);
    check(
      frameInfo.display !== "none" && frameInfo.w > 0 && frameInfo.h > 0,
      `custom window buttons are visible (display=${frameInfo.display}, size=${frameInfo.w}x${frameInfo.h})`,
    );
    const frameDelta = frameInfo.outerH - frameInfo.innerH;
    // 有系统标题栏时 outer-inner 约 31px+；无边框仅剩缩放边框（实测 7px 内），阈值 16 足以区分。
    check(
      frameDelta >= 0 && frameDelta <= 16,
      `frameless window has no native title bar (outerH-innerH=${frameDelta})`,
    );
    check(
      (await hostUi.evaluate("document.documentElement.dataset.frame")) === "custom",
      "custom frame mode is exposed on documentElement",
    );
    // ---- native 模式静态检查（Linux 原生边框）：切 dataset.frame 后 win-btns 隐藏且拖拽区禁用 ----
    const nativeFrame = await hostUi.evaluate(`(() => {
      const root = document.documentElement;
      const previous = root.dataset.frame;
      root.dataset.frame = 'native';
      const box = document.getElementById('win-btns');
      const dragZone = document.getElementById('drag-zone');
      const tabRow = document.getElementById('tab-row');
      const appRegion = (el) => {
        const style = getComputedStyle(el);
        return (style.getPropertyValue('-webkit-app-region') || style.webkitAppRegion || '').trim();
      };
      const result = {
        display: getComputedStyle(box).display,
        dragZone: appRegion(dragZone),
        tabRow: appRegion(tabRow),
      };
      root.dataset.frame = previous;
      return result;
    })()`);
    check(
      nativeFrame.display === "none",
      `native mode hides win-btns (display=${nativeFrame.display})`,
    );
    check(
      nativeFrame.dragZone === "no-drag" && nativeFrame.tabRow === "no-drag",
      `native mode disables app-region drag (drag-zone=${nativeFrame.dragZone}, tab-row=${nativeFrame.tabRow})`,
    );
    // ---- 最大化按钮：真实点击后 isMaximized=true 且图标切成还原；再点还原 ----
    await hostUi.clickSelector("#win-max", "maximize button");
    await waitFor(
      async () => (await hostUi.evaluate("window.bt.window.isMaximized()")) === true,
      5_000,
      "win-max maximizes the window",
    );
    check((await hostUi.evaluate("window.bt.window.isMaximized()")) === true, "win-max sets isMaximized=true");
    await hostUi.waitFor("document.getElementById('win-max').title === '还原'", "maximized icon switches to restore");
    check(
      (await hostUi.evaluate("document.getElementById('win-max').querySelector('svg')?.classList.contains('lucide-copy') === true")) === true,
      "win-max switches to the restore (copy) icon when maximized",
    );
    await hostUi.clickSelector("#win-max", "restore button");
    await waitFor(
      async () => (await hostUi.evaluate("window.bt.window.isMaximized()")) === false,
      5_000,
      "win-max restores the window",
    );
    check((await hostUi.evaluate("window.bt.window.isMaximized()")) === false, "win-max toggles back to isMaximized=false");
    // ---- 双击工具栏空白区（drag-zone）切换最大化 ----
    await hostUi.evaluate("document.getElementById('drag-zone').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
    await waitFor(
      async () => (await hostUi.evaluate("window.bt.window.isMaximized()")) === true,
      5_000,
      "double-click drag-zone maximizes the window",
    );
    await hostUi.evaluate("document.getElementById('drag-zone').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
    await waitFor(
      async () => (await hostUi.evaluate("window.bt.window.isMaximized()")) === false,
      5_000,
      "double-click drag-zone restores the window",
    );
    check(true, "double-clicking the toolbar blank area toggles maximize");

    // ---- 地址栏联动：外部 navigate 更新地址栏 ----
    await api("/api/navigate", { url: urlA });
    await hostUi.waitFor(
      `document.getElementById('addr').value === ${JSON.stringify(urlA)}`,
      "address bar follows /api/navigate",
      10_000,
    );
    check(
      (await hostUi.evaluate("document.getElementById('addr').value")) === urlA,
      "address bar is no longer stuck on about:blank",
    );

    // ---- 地址栏回车导航 ----
    await hostUi.evaluate(`(() => {
      const addr = document.getElementById('addr');
      addr.value = ${JSON.stringify(urlB)};
      addr.dispatchEvent(new Event('input', { bubbles: true }));
      addr.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    })()`);
    await waitFor(
      async () => String((await api("/api/status", {})).url).includes("/p4-b.html"),
      10_000,
      "address bar enter navigates",
    );
    await hostUi.waitFor(
      `document.getElementById('addr').value === ${JSON.stringify(urlB)}`,
      "address bar reflects the entered URL",
      10_000,
    );

    // ---- 后退 / 前进 / 刷新按钮（真实点击）----
    await hostUi.clickSelector("#btn-back", "back button");
    await waitFor(
      async () => String((await api("/api/status", {})).url).includes("/p4-a.html"),
      10_000,
      "back button navigates back",
    );
    await hostUi.clickSelector("#btn-forward", "forward button");
    await waitFor(
      async () => String((await api("/api/status", {})).url).includes("/p4-b.html"),
      10_000,
      "forward button navigates forward",
    );
    await api("/api/evaluate", { script: "window.__p4ReloadMarker = 1" });
    await hostUi.clickSelector("#btn-reload", "reload button");
    await waitFor(
      async () => {
        const marker = await api("/api/evaluate", { script: "window.__p4ReloadMarker === undefined" }).catch(() => false);
        const url = String((await api("/api/status", {})).url);
        return marker === true && url.includes("/p4-b.html");
      },
      10_000,
      "reload button reloads the page",
    );

    // ---- 面板开合（工具栏按钮真实点击）----
    await hostUi.clickSelector("#btn-panel", "panel button");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === true", "panel opens");
    check(
      (await hostUi.evaluate("document.getElementById('btn-panel')?.classList.contains('active')")) === true,
      "panel button shows active state while open",
    );
    await hostUi.clickSelector("#btn-panel", "panel button");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === false", "panel closes");

    // ---- 主题切换（面板配置页）----
    await hostUi.clickSelector("#btn-panel", "panel button");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === true", "panel opens for config");
    await hostUi.evaluate("document.getElementById('tab-config').click()");
    await hostUi.waitFor(
      "document.getElementById('tab-config-pane')?.hidden === false",
      "config tab is shown",
    );
    await hostUi.evaluate(`(() => {
      const select = document.getElementById('theme-select');
      select.value = 'light';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await hostUi.waitFor("document.documentElement.dataset.theme === 'light'", "theme switches to light");
    const lightBg = await hostUi.evaluate(
      "getComputedStyle(document.getElementById('bt-toolbar')).backgroundColor",
    );
    check(lightBg === "rgb(240, 240, 240)", `light theme applies toolbar colors: ${lightBg}`);
    await hostUi.evaluate(`(() => {
      const select = document.getElementById('theme-select');
      select.value = 'dark';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await hostUi.waitFor("document.documentElement.dataset.theme === 'dark'", "theme switches to dark");
    const darkBg = await hostUi.evaluate(
      "getComputedStyle(document.getElementById('bt-toolbar')).backgroundColor",
    );
    check(darkBg === "rgb(20, 20, 20)", `dark theme applies toolbar colors: ${darkBg}`);

    // 设备预设由 /api/device/list 填充（证明面板 HTTP 视图 API 已接通）
    await hostUi.waitFor(
      "document.querySelectorAll('#device-select option').length > 1",
      "device presets load into the panel select",
    );
    check(
      (await hostUi.evaluate(
        "[...document.querySelectorAll('#device-select option')].some((o) => o.value === 'iphone-13')",
      )) === true,
      "panel device select contains the backend presets",
    );

    // 面板关闭按钮（DOM 点击，验证收起）
    await hostUi.evaluate("document.getElementById('btn-panel-close').click()");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === false", "panel close button closes");

    // ---- 面板打开时：地址栏回车 / 新建标签 / 切换标签 自动收起面板 ----
    await hostUi.clickSelector("#btn-panel", "panel button");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === true", "panel opens before address Enter");
    await hostUi.evaluate(`(() => {
      const input = document.getElementById('addr');
      input.focus();
      input.value = ${JSON.stringify(urlA)};
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    })()`);
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === false", "address bar Enter closes panel");

    await hostUi.clickSelector("#btn-panel", "panel button");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === true", "panel opens before new tab");
    await hostUi.clickSelector("#btn-add", "new tab button");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === false", "new tab closes panel");
    await hostUi.waitFor("document.querySelectorAll('#tabs .tab').length === 2", "new tab created");

    await hostUi.clickSelector("#btn-panel", "panel button");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === true", "panel opens before switch tab");
    await hostUi.evaluate("document.querySelector('#tabs .tab:not(.active)')?.click()");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === false", "switch tab closes panel");

    // 关闭多出的标签，恢复单标签状态
    await hostUi.evaluate("document.querySelector('#tabs .tab:not(.active) .tab-close')?.click()");
    await hostUi.waitFor("document.querySelectorAll('#tabs .tab').length === 1", "extra tab closed");

    // ---- 批注：工具栏进入 → 覆盖层 active → 点击页面生成记录 → Escape 退出 ----
    await api("/api/navigate", { url: urlA });
    await waitFor(
      async () => String((await api("/api/status", {})).url).includes("/p4-a.html"),
      10_000,
      "fixture A loaded",
    );
    const recordsBefore = await api("/api/annotate/records", {});
    await hostUi.clickSelector("#btn-annotate", "annotate button");
    await hostUi.waitFor(
      "document.getElementById('bt-overlay')?.classList.contains('active') === true" +
        " && document.getElementById('bt-overlay')?.getAttribute('data-mode') === 'annotate'",
      "overlay activates in annotate mode",
    );
    check(
      (await hostUi.evaluate("document.getElementById('btn-annotate')?.classList.contains('active')")) === true,
      "annotate toolbar button reflects active mode",
    );
    const guestRect = await hostUi.evaluate(`(() => {
      const r = document.getElementById('guest').getBoundingClientRect();
      return { left: r.left, top: r.top };
    })()`);
    check(guestRect.top > 0, `guest area sits below the toolbar (top=${guestRect.top})`);
    await hostUi.clickAt(Math.round(guestRect.left + 80), Math.round(guestRect.top + 80));
    await waitFor(
      async () => {
        const records = await api("/api/annotate/records", {});
        return records.length > recordsBefore.length ? records : null;
      },
      10_000,
      "overlay click creates an annotation record",
    );
    const created = (await api("/api/annotate/records", {})).find(
      (item) => !recordsBefore.some((before) => before.index === item.index),
    );
    check(created && /#target$/.test(created.selector), `annotation hits #target: ${JSON.stringify(created?.selector)}`);
    await hostUi.waitFor(
      "document.getElementById('note-pop')?.style.display === 'block'",
      "annotation note popover opens after click",
    );
    // Escape 由宿主兜底退出批注模式
    await hostUi.evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await hostUi.waitFor(
      "document.getElementById('bt-overlay')?.classList.contains('active') === false" +
        " && document.getElementById('bt-overlay')?.getAttribute('data-mode') === 'none'",
      "Escape exits annotate mode",
    );
    check(
      (await hostUi.evaluate("document.getElementById('note-pop')?.style.display")) === "none",
      "note popover closes when leaving annotate mode",
    );

    // ---- 截图按钮：生成 screenshot 记录 ----
    const beforeShot = await api("/api/annotate/records", {});
    await hostUi.clickSelector("#btn-shot", "screenshot button");
    const shotRecord = await waitFor(
      async () => {
        const records = await api("/api/annotate/records", {});
        return records.find(
          (item) => item.type === "screenshot" && !beforeShot.some((before) => before.index === item.index),
        );
      },
      15_000,
      "screenshot button creates a screenshot record",
    );
    check(shotRecord && shotRecord.hasImage === true, "screenshot record carries a captured image");

    // ---- 下载角标：下载完成后仍显示未读；点下载按钮（打开下载视图）才消失 ----
    const downloadUrl = `http://127.0.0.1:${fixturePort}/p4-download.html`;
    await api("/api/navigate", { url: downloadUrl });
    await waitFor(
      async () => String((await api("/api/status", {})).url).includes("/p4-download.html"),
      10_000,
      "download fixture loaded",
    );
    await api("/api/click", { selector: "#download" });
    const completedDownload = await waitFor(
      async () => {
        const snapshot = await api("/api/downloads", {});
        for (const group of snapshot.groups ?? []) {
          const found = (group.items ?? []).find((item) => item.state === "completed");
          if (found) return found;
        }
        return null;
      },
      15_000,
      "download reaches the completed state",
    );
    check(!!completedDownload?.filename, `download completed: ${completedDownload?.filename}`);
    await sleep(1500);
    await hostUi.waitFor(
      "document.getElementById('dl-badge')?.hidden === false && document.getElementById('dl-badge').textContent !== ''",
      "unread download badge stays visible after completion",
    );
    check(
      (await hostUi.evaluate("document.getElementById('dl-badge').hidden")) === false,
      "download badge is visible in the completed state",
    );

    // ---- 下载按钮：打开面板并切到下载视图（同时清掉未读角标）----
    await hostUi.clickSelector("#btn-downloads", "downloads button");
    await hostUi.waitFor(
      "document.getElementById('bt-panel')?.classList.contains('open') === true" +
        " && document.getElementById('view-downloads-pane')?.hidden === false",
      "downloads button opens the downloads view",
    );
    await hostUi.waitFor(
      "document.getElementById('dl-badge')?.hidden === true",
      "downloads button clears the unread badge",
    );
    check(
      (await hostUi.evaluate("document.getElementById('dl-badge').hidden")) === true,
      "clicking the downloads button clears the unread badge",
    );
    await hostUi.evaluate("document.getElementById('btn-panel-close').click()");
    await hostUi.waitFor("document.getElementById('bt-panel')?.classList.contains('open') === false", "panel closes after downloads");

    // 面板记录列表已渲染批注 + 截图记录
    await hostUi.waitFor("document.querySelectorAll('#records .rec').length >= 2", "panel renders records");

    // ---- 新建标签按钮 ----
    const tabsBefore = (await api("/api/tabs", {})).tabs.length;
    await hostUi.clickSelector("#btn-add", "new tab button");
    await waitFor(
      async () => (await api("/api/tabs", {})).tabs.length > tabsBefore,
      10_000,
      "new tab button opens a tab",
    );
    await hostUi.waitFor(
      `document.getElementById('tabs').children.length === ${tabsBefore + 1}`,
      "new tab renders in the toolbar",
    );
    // 让宿主标签轮询先观察到「多了一个标签」再关闭，避免开+关落在同一轮询间隔内被签名去重跳过。
    await sleep(1500);
    await api("/api/tabs/close", { index: tabsBefore });

    // ---- 标签过多折叠：展开箭头出现 → 下拉列表 → 选项切换/收起 → 不溢出时箭头隐藏 ----
    await hostUi.waitFor(
      "document.getElementById('tabs').children.length === 1",
      "single tab after closing the extra tab",
    );
    const createdCount = 12;
    for (let i = 0; i < createdCount; i += 1) {
      await api("/api/tabs/new", { url: `${urlA}?fold=${i}` });
    }
    const allTabs = (await api("/api/tabs", {})).tabs;
    check(
      allTabs.length === createdCount + 1,
      `created 12+ tabs for overflow: ${allTabs.length}`,
    );
    await hostUi.waitFor(
      "document.getElementById('tab-row').classList.contains('folded') === true" +
        ` && document.getElementById('tab-expand').hidden === false` +
        ` && document.getElementById('tabs').children.length === ${createdCount + 1}`,
      "overflow shows the expand arrow and folded class",
      15_000,
    );
    check(
      (await hostUi.evaluate("getComputedStyle(document.getElementById('tabs')).overflowX")) === "hidden",
      "folded tab row hides horizontal overflow",
    );
    await hostUi.clickSelector("#tab-expand", "tab expand arrow");
    await hostUi.waitFor("document.getElementById('tab-list').hidden === false", "tab list opens");
    const activeTab = allTabs.find((tab) => tab.active === true);
    const listInfo = await hostUi.evaluate(`(() => {
      const list = document.getElementById('tab-list');
      const items = [...list.querySelectorAll('.tab-item')];
      const active = items.filter((item) => item.classList.contains('active'));
      const other = items.find((item) => !item.classList.contains('active'));
      const arrow = document.getElementById('tab-expand').getBoundingClientRect();
      const rect = list.getBoundingClientRect();
      return {
        count: items.length,
        activeIds: active.map((item) => Number(item.dataset.tabId)),
        activeText: active[0]?.textContent ?? '',
        hasClose: items.every((item) => !!item.querySelector('.tab-item-close')),
        belowArrow: rect.top >= Math.round(arrow.bottom) - 1,
        bottom: rect.bottom,
        scrollable: list.scrollHeight > list.clientHeight,
        activeBg: active[0] ? getComputedStyle(active[0]).backgroundColor : '',
        otherBg: other ? getComputedStyle(other).backgroundColor : '',
      };
    })()`);
    check(listInfo.count === createdCount + 1, `tab list shows all tabs: ${listInfo.count}`);
    check(
      listInfo.activeIds.length === 1 && listInfo.activeIds[0] === activeTab.id,
      `tab list highlights the active tab once: ${JSON.stringify(listInfo.activeIds)} vs ${activeTab.id}`,
    );
    check(listInfo.activeText.length > 0, `active tab item shows a title: ${listInfo.activeText}`);
    check(listInfo.hasClose === true, "every tab list item has a close button");
    check(listInfo.belowArrow === true, "tab list opens below the expand arrow");
    check(listInfo.bottom > 72, `tab list overflows past the 72px toolbar: bottom=${listInfo.bottom}`);
    check(listInfo.scrollable === true, "long tab list is scrollable");
    check(
      listInfo.activeBg !== listInfo.otherBg && listInfo.activeBg !== "rgba(0, 0, 0, 0)",
      `active tab item is highlighted: active=${listInfo.activeBg}, other=${listInfo.otherBg}`,
    );

    const pick = await hostUi.evaluate(`(() => {
      const list = document.getElementById('tab-list');
      const listRect = list.getBoundingClientRect();
      for (const item of list.querySelectorAll('.tab-item:not(.active)')) {
        const r = item.getBoundingClientRect();
        if (r.top >= listRect.top && r.bottom <= listRect.bottom) {
          return {
            id: Number(item.dataset.tabId),
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          };
        }
      }
      return null;
    })()`);
    check(!!pick, "a visible non-active tab item is available to click");
    await hostUi.clickAt(pick.x, pick.y);
    await hostUi.waitFor(
      "document.getElementById('tab-list').hidden === true",
      "tab list closes after picking an item",
    );
    const switchedTab = await waitFor(
      async () => {
        const data = await api("/api/tabs", {});
        const active = data.tabs.find((tab) => tab.active === true);
        return active && active.id === pick.id ? active : null;
      },
      10_000,
      "picking a tab item switches the active tab",
    );
    check(switchedTab.id === pick.id, `clicking a list item switches to tab ${pick.id}`);
    await hostUi.waitFor(
      `document.querySelector('#tabs .tab.active')?.title === ${JSON.stringify(switchedTab.url)}`,
      "toolbar active chip follows the picked tab",
      10_000,
    );

    await hostUi.clickSelector("#tab-expand", "tab expand arrow");
    await hostUi.waitFor("document.getElementById('tab-list').hidden === false", "tab list reopens");
    await hostUi.evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await hostUi.waitFor("document.getElementById('tab-list').hidden === true", "Escape closes the tab list");
    await hostUi.clickSelector("#tab-expand", "tab expand arrow");
    await hostUi.waitFor("document.getElementById('tab-list').hidden === false", "tab list reopens for outside click");
    await hostUi.clickSelector("#drag-zone", "blank toolbar area");
    await hostUi.waitFor(
      "document.getElementById('tab-list').hidden === true",
      "outside click closes the tab list",
    );
    check(true, "Escape and outside click both close the tab list");

    while ((await api("/api/tabs", {})).tabs.length > 1) {
      await api("/api/tabs/close", { index: 1 });
    }
    await hostUi.waitFor(
      "document.getElementById('tab-row').classList.contains('folded') === false" +
        " && document.getElementById('tab-expand').hidden === true" +
        " && document.getElementById('tabs').children.length === 1",
      "expand arrow hides when tabs fit again",
      10_000,
    );
    check(
      (await hostUi.evaluate("document.getElementById('tab-expand').hidden")) === true,
      "expand arrow is hidden when tabs do not overflow",
    );

    // ---- about:blank guest 底色跟随主题：深色新建不露白；浅色切回白 ----
    async function switchThemeViaPanel(value) {
      await hostUi.evaluate(`(() => {
        const select = document.getElementById('theme-select');
        select.value = ${JSON.stringify(value)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      await hostUi.waitFor(
        `document.documentElement.dataset.theme === ${JSON.stringify(value)}`,
        `theme switches to ${value} for blank tab`,
      );
    }
    await switchThemeViaPanel("dark");
    const darkHostBg = await hostUi.evaluate(
      "getComputedStyle(document.getElementById('guest')).backgroundColor",
    );
    check(darkHostBg === "rgb(30, 30, 30)", `dark theme sets #guest background: ${darkHostBg}`);
    const blankBefore = (await api("/api/tabs", {})).tabs.length;
    await api("/api/tabs/new", { url: "about:blank" });
    await waitFor(
      async () => (await api("/api/tabs", {})).tabs.length > blankBefore,
      10_000,
      "about:blank tab opened",
    );
    await waitFor(
      async () => {
        const active = (await api("/api/tabs", {})).tabs.find((tab) => tab.active === true);
        return active && active.url === "about:blank" ? active : null;
      },
      10_000,
      "about:blank tab is active",
    );
    const darkBlankPixel = await waitFor(
      async () => {
        const shot = await api("/api/screenshot", {});
        const pixel = centerPixelFromPng(shot.base64);
        return pixel.a === 255 && pixel.r >= 20 && pixel.r <= 48 && pixel.g >= 20 && pixel.g <= 48 && pixel.b >= 20 && pixel.b <= 48
          ? pixel
          : null;
      },
      10_000,
      "about:blank center pixel is #1e1e1e in dark theme",
    );
    check(
      darkBlankPixel.a === 255 &&
        darkBlankPixel.r >= 20 && darkBlankPixel.r <= 48 &&
        darkBlankPixel.g >= 20 && darkBlankPixel.g <= 48 &&
        darkBlankPixel.b >= 20 && darkBlankPixel.b <= 48,
      `dark about:blank center pixel is #1e1e1e: rgba(${darkBlankPixel.r},${darkBlankPixel.g},${darkBlankPixel.b},${darkBlankPixel.a})`,
    );

    await switchThemeViaPanel("light");
    const lightBlankPixel = await waitFor(
      async () => {
        const shot = await api("/api/screenshot", {});
        const pixel = centerPixelFromPng(shot.base64);
        return pixel.r >= 240 && pixel.g >= 240 && pixel.b >= 240 ? pixel : null;
      },
      10_000,
      "about:blank center pixel returns white in light theme",
    );
    check(
      lightBlankPixel.r >= 245 && lightBlankPixel.g >= 245 && lightBlankPixel.b >= 245,
      `light about:blank center pixel is white: rgba(${lightBlankPixel.r},${lightBlankPixel.g},${lightBlankPixel.b},${lightBlankPixel.a})`,
    );
    const lightHostBg = await hostUi.evaluate(
      "getComputedStyle(document.getElementById('guest')).backgroundColor",
    );
    check(lightHostBg === "rgb(255, 255, 255)", `light theme sets #guest background: ${lightHostBg}`);

    const forbidden = /Unable to load preload script|ERR_FILE_NOT_FOUND|Failed to load URL bt-ui/i;
    check(!forbidden.test(stderr), `stderr has no preload/bt-ui load errors${forbidden.test(stderr) ? `: ${stderr}` : ""}`);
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

  console.log(`p4-ui: ${assertions} assertions passed`);
}

main().catch((error) => {
  console.error(`p4-ui failed: ${error?.stack || error}`);
  process.exit(1);
});
