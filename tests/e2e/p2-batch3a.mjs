#!/usr/bin/env node
/**
 * P2 第三批 A E2E：窗口 / 设备 / 注入 / 媒体（10 条命令）。
 *
 * 覆盖：open_window（已开聚焦 / 关闭后重开）、close（不退出进程 + 关闭指引）、
 *       show_notification、resize（下限 360）、set_device（预设视口）、
 *       custom_user_agent（后续导航生效）、devtools（open/close + CDP 恢复）、
 *       inject（add/test/生效/disable/remove）、fake_audio/fake_video（未启用 → 重启生效）。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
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

async function postFail(baseUrl, token, path, body, timeoutMs = 30_000) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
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

/** 视口尺寸由宿主窗口异步传导到 guest，必须轮询到目标值，不能立即断言布局。 */
function waitForViewport(api, width, height, label, tolerance = 2) {
  return waitFor(
    async () => {
      const viewport = await api("/api/evaluate", { script: "({ w: innerWidth, h: innerHeight })" });
      const matched =
        viewport &&
        Math.abs(viewport.w - width) <= tolerance &&
        Math.abs(viewport.h - height) <= tolerance;
      return matched ? viewport : null;
    },
    10_000,
    label,
  );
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

function createFixtureServer() {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/p2-inject.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(fixtures, "p2-inject.html")));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
}

async function main() {
  const build = spawnSync(process.execPath, [join(root, "electron", "build.mjs")], { stdio: "inherit", cwd: root });
  if (build.status !== 0) throw new Error("electron build failed");

  const electronPath = require("electron");
  if (typeof electronPath !== "string") throw new Error("electron binary path is unavailable");

  const fixtureServer = createFixtureServer();
  const fixturePort = await listen(fixtureServer);
  const baseFixture = `http://127.0.0.1:${fixturePort}`;
  const port = await freePort();
  const token = `p2-batch3a-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p2b3a-userdata-"));
  const baseUrl = `http://127.0.0.1:${port}`;

  let stdout = "";
  let stderr = "";
  const child = spawn(
    electronPath,
    [
      mainBundle,
      "--port", String(port),
      "--token", token,
      "--user-data-dir", userDataDir,
      "--title", "p2-batch3a",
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
  const apiFail = (path, body, timeoutMs) => postFail(baseUrl, token, path, body, timeoutMs);

  try {
    await waitFor(
      async () => {
        const status = await api("/api/status", {}).catch(() => null);
        return status && status.open && status.ready ? status : null;
      },
      30_000,
      "instance ready",
    );

    // about:blank 的 guest 视口在首次导航前不随 webview 尺寸更新，先落到真实页面。
    await api("/api/navigate", { url: `${baseFixture}/p2-inject.html?boot=1` });

    // ---- open_window：已开则聚焦 ----
    const focused = await api("/api/open_window", {});
    check(focused.opened === true && focused.focused === true, "open_window focuses the existing window");

    // ---- resize：内容区下限 360 + 正常尺寸 ----
    const small = await api("/api/resize", { width: 200, height: 200 });
    check(small.resized === true && small.clamped === true, "resize clamps below the 360 minimum");
    check(small.content.w === 360 && small.content.h === 360, "resize content is clamped to 360x360");
    const viewportSmall = await waitForViewport(api, 360, 360, "clamped viewport");
    check(Math.abs(viewportSmall.w - 360) <= 2 && Math.abs(viewportSmall.h - 360) <= 2,
      `resize applies the clamped viewport: ${JSON.stringify(viewportSmall)}`);

    const normal = await api("/api/resize", { width: 800, height: 600 });
    check(normal.clamped === false, "resize keeps an in-range size");
    const viewportNormal = await waitForViewport(api, 800, 600, "requested viewport");
    check(Math.abs(viewportNormal.w - 800) <= 2 && Math.abs(viewportNormal.h - 600) <= 2,
      `resize applies the requested viewport: ${JSON.stringify(viewportNormal)}`);
    const badSize = await apiFail("/api/resize", { width: "abc", height: 600 });
    check(/width must be a positive integer/.test(badSize), `resize rejects an invalid width: ${badSize}`);

    // ---- set_device：预设视口 + UA ----
    const devices = await api("/api/device/list", {});
    check(Array.isArray(devices.devices) && devices.devices.some((d) => d.name === "iphone-13"),
      "set_device lists the presets");
    const applied = await api("/api/device", { name: "iphone-13" });
    check(applied.device === "iphone-13", "set_device applies the named preset");
    // 预设内容区 390x844；工作区不足时窗口被钳制（screenClamped），此时按实际生效高度断言。
    check(applied.content.w === 390, `set_device applies the preset width: ${JSON.stringify(applied.content)}`);
    if (applied.screenClamped === true) {
      check(applied.content.h > 360 && applied.content.h < 844,
        `set_device clamps the preset height to the work area: ${JSON.stringify(applied.content)}`);
    } else {
      check(applied.content.h === 844, `set_device applies the preset height: ${JSON.stringify(applied.content)}`);
    }
    check(applied.width === applied.content.w && applied.height === applied.content.h,
      "set_device reports the applied content size");
    check(applied.uaReset === false, "set_device with a UA preset reports uaReset=false");
    // 非整数 DPI 缩放下窗口内容区会有 1-2px 取整误差（实测 390x680 → guest 392x682）
    const deviceViewport = await waitForViewport(api, applied.content.w, applied.content.h, "preset viewport", 2);
    check(Math.abs(deviceViewport.w - applied.content.w) <= 2 && Math.abs(deviceViewport.h - applied.content.h) <= 2,
      `set_device applies the preset viewport: ${JSON.stringify(deviceViewport)}`);
    // 预设 ua=null 时必须真正撤销覆盖（reset 路径回归）。
    const resetDevice = await api("/api/device", { name: "desktop-720p" });
    check(resetDevice.uaReset === true, "set_device with a null-UA preset reports uaReset=true");
    const uaAfterReset = await waitFor(
      async () => {
        const ua = await api("/api/evaluate", { script: "navigator.userAgent" });
        return typeof ua === "string" && ua && !ua.includes("iPhone") ? ua : null;
      },
      10_000,
      "UA reset to the engine default",
    );
    check(!String(uaAfterReset).includes("iPhone"), `set_device resets the UA override: ${uaAfterReset}`);
    const unknownDevice = await apiFail("/api/device", { name: "no-such-device" });
    check(/unknown device: no-such-device/.test(unknownDevice), `set_device rejects an unknown name: ${unknownDevice}`);

    // ---- custom_user_agent：对后续导航生效 ----
    const uaSet = await api("/api/user-agent", { userAgent: "bt-e2e-ua" });
    check(uaSet.set === true, "custom_user_agent reports set");
    check(await api("/api/evaluate", { script: "navigator.userAgent" }) === "bt-e2e-ua",
      "custom_user_agent overrides navigator.userAgent");
    await api("/api/navigate", { url: `${baseFixture}/p2-inject.html?ua=1` });
    check(await api("/api/evaluate", { script: "navigator.userAgent" }) === "bt-e2e-ua",
      "custom_user_agent survives the next navigation");
    const badUa = await apiFail("/api/user-agent", {});
    check(/userAgent is required/.test(badUa), `custom_user_agent requires the flag: ${badUa}`);

    // ---- show_notification ----
    const notified = await api("/api/notify", { message: "p2-batch3a notice", type: "info" });
    check(notified.notified === true, "show_notification reports notified");
    const badNotice = await apiFail("/api/notify", {});
    check(/message is required/.test(badNotice), `show_notification requires a message: ${badNotice}`);

    // ---- devtools：open/close 后 CDP 恢复 ----
    const opened = await api("/api/devtools", { action: "open" });
    check(opened.open === true && opened.supported === true, "devtools opens");
    const closedDevtools = await api("/api/devtools", { action: "close" });
    check(closedDevtools.open === false, "devtools closes");
    check(await api("/api/evaluate", { script: "1 + 1" }) === 2, "CDP is usable after closing devtools");
    const badDevtools = await apiFail("/api/devtools", { action: "nope" });
    check(/unknown action: nope/.test(badDevtools), `devtools rejects an unknown action: ${badDevtools}`);

    // ---- inject：add/test/生效/disable/remove ----
    const fixtureUrl = `${baseFixture}/p2-inject.html?inject=1`;
    const added = await api("/api/inject/rules", {
      action: "add",
      match: "*p2-inject.html*",
      items: [{ kind: "text", code: "window.__injected = 'yes'; document.title = 'injected';", name: "hook.js" }],
    });
    const ruleId = added.rule.id;
    check(typeof ruleId === "string" && ruleId.length > 0, "inject add returns the rule id");
    const tested = await api("/api/inject/test", { url: fixtureUrl });
    check(Array.isArray(tested.matched) && tested.matched.includes(ruleId), "inject test matches the rule");
    check(tested.items === 1, "inject test counts the rule items");

    await api("/api/navigate", { url: fixtureUrl });
    const injected = await waitFor(
      async () => (await api("/api/evaluate", { script: "window.__injected ?? null" })) === "yes",
      10_000,
      "inject rule applied after load",
    );
    check(injected === true, "inject runs on did-finish-load");
    check(await api("/api/evaluate", { script: "document.title" }) === "injected",
      "inject side effects are visible in the page");

    const disabled = await api("/api/inject/rules", { action: "disable", id: ruleId });
    check(disabled.rules.find((rule) => rule.id === ruleId)?.enabled === false, "inject disable persists");
    await api("/api/navigate", { url: `${fixtureUrl}&disabled=1` });
    await sleep(600);
    check(await api("/api/evaluate", { script: "window.__injected ?? null" }) === null,
      "a disabled inject rule does not run");

    const removed = await api("/api/inject/rules", { action: "remove", id: ruleId });
    check(removed.rules.length === 0, "inject remove deletes the rule");
    const missingRule = await apiFail("/api/inject/rules", { action: "remove", id: ruleId });
    check(/rule not found/.test(missingRule), `inject remove reports a missing rule: ${missingRule}`);

    // ---- fake_audio / fake_video：未启用 → 已配置需重启 ----
    const audio = await api("/api/media/audio", { kind: "tone", freq: 440 });
    check(audio.requiresRestart === true && /重启/.test(String(audio.message)),
      "fake_audio reports restart-required when the startup switch is off");
    const badAudio = await apiFail("/api/media/audio", { kind: "nope" });
    check(/unknown kind: nope/.test(badAudio), `fake_audio rejects an unknown kind: ${badAudio}`);

    const video = await api("/api/media/video", { kind: "video", url: `${baseFixture}/clip.mp4` });
    check(video.requiresRestart === true && /重启/.test(String(video.message)),
      "fake_video reports restart-required when the startup switch is off");
    const badVideo = await apiFail("/api/media/video", { kind: "video" });
    check(/url is required/.test(badVideo), `fake_video requires a url: ${badVideo}`);

    // ---- close：不退出进程 + 关闭指引 + open_window 重开 ----
    const closed = await api("/api/close", {});
    check(closed.closed === true, "close returns closed");
    const statusAfterClose = await api("/api/status", {});
    check(statusAfterClose.open === false, "close hides the window without exiting the process");
    const closedError = await apiFail("/api/evaluate", { script: "1" });
    check(/Browser is closed\. Call open_window to open it first, then retry\./.test(closedError),
      `commands after close report the closed guidance: ${closedError}`);
    check(child.exitCode === null && child.signalCode === null, "the electron process is still alive after close");

    const reopened = await api("/api/open_window", {});
    check(reopened.opened === true, "open_window reopens the closed window");
    const statusReopened = await waitFor(
      async () => {
        const status = await api("/api/status", {});
        return status.open && status.ready ? status : null;
      },
      15_000,
      "reopened window ready",
    );
    check(statusReopened.open === true && statusReopened.ready === true, "the reopened window is ready again");
    check(await api("/api/evaluate", { script: "2 + 2" }) === 4, "commands work again after open_window");
  } catch (error) {
    process.stderr.write(`\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`);
    throw error;
  } finally {
    fixtureServer.close();
    killByPid(child);
    if (!keepTemp) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
  }

  console.log(`p2-batch3a: ${assertions} assertions passed`);
}

main().catch((error) => {
  console.error(`p2-batch3a failed: ${error?.stack || error}`);
  process.exit(1);
});

