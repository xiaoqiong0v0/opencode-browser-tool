#!/usr/bin/env node
/**
 * P2 第一批 E2E：输入/选择器（12）+ 基础 Driver（4）。
 *
 * 覆盖：fill/clear/select/hover/press_key/type/scroll/scroll_to_element/
 *       get_element_state/get_dropdown_options/iframe_click/iframe_fill/
 *       get_visible_html/upload_file/get_accessibility_tree/wait_for_selector
 * 以及错误路径：非法选择器、超时、不可见/禁用元素。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const fixturePath = join(here, "fixtures", "p2-input.html");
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
    if (req.url === "/p2-input.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(fixturePath));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  const fixturePort = await listen(fixtureServer);
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/p2-input.html`;
  const port = await freePort();
  const token = `p2-e2e-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p2-e2e-"));
  const baseUrl = `http://127.0.0.1:${port}`;

  let stdout = "";
  let stderr = "";
  const child = spawn(
    electronPath,
    [mainBundle, "--port", String(port), "--token", token, "--user-data-dir", userDataDir, "--title", "p2-e2e"],
    {
      cwd: root,
      env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });

  try {
    await waitFor(
      async () => {
        const status = await post(baseUrl, token, "/api/status", {}).catch(() => null);
        return status && status.open && status.ready ? status : null;
      },
      30_000,
      "instance ready",
    );
    await post(baseUrl, token, "/api/navigate", { url: fixtureUrl });

    // ---- fill / clear ----
    const filled = await post(baseUrl, token, "/api/fill", { selector: "#text", value: "replaced" });
    check(filled.filled === true, "fill reports filled");
    check(await post(baseUrl, token, "/api/evaluate", { script: "document.querySelector('#text').value" }) === "replaced",
      "fill replaced the input value");

    const filledArea = await post(baseUrl, token, "/api/fill", { selector: "#area", value: "line" });
    check(filledArea.filled === true, "fill works on a textarea");

    const cleared = await post(baseUrl, token, "/api/clear", { selector: "#text" });
    check(cleared.cleared === true, "clear reports cleared");
    check(await post(baseUrl, token, "/api/evaluate", { script: "document.querySelector('#text').value" }) === "",
      "clear emptied the input");

    const filledEmpty = await post(baseUrl, token, "/api/fill", { selector: "#text", value: "" });
    check(filledEmpty.filled === true, "fill accepts an empty value");
    check(await post(baseUrl, token, "/api/evaluate", { script: "document.querySelector('#text').value" }) === "",
      "fill with an empty value cleared the input");

    const filledEditor = await post(baseUrl, token, "/api/fill", { selector: "#editor", value: "edited-content" });
    check(filledEditor.filled === true, "fill works on contenteditable");
    check(await post(baseUrl, token, "/api/evaluate", { script: "document.getElementById('editor').textContent" }) === "edited-content",
      "fill replaced contenteditable text");

    const fillMissing = await postFail(baseUrl, token, "/api/fill", { selector: "#nope", value: "x" });
    check(/element not found/.test(fillMissing), `fill on a missing element fails: ${fillMissing}`);
    const fillBadSelector = await postFail(baseUrl, token, "/api/fill", { selector: "[[[", value: "x" });
    check(fillBadSelector.length > 0, "fill on an invalid selector fails");

    // ---- type（追加，不清空）+ press_key ----
    const typed = await post(baseUrl, token, "/api/type", { selector: "#typed", text: "abc" });
    check(typed.inserted === 3 && typed.focused === true && typed.entered === false, "type reports insert count");
    await post(baseUrl, token, "/api/type", { selector: "#typed", text: "def" });
    check(await post(baseUrl, token, "/api/evaluate", { script: "document.querySelector('#typed').value" }) === "abcdef",
      "type appends without clearing");

    const pressed = await post(baseUrl, token, "/api/press-key", { key: "Backspace" });
    check(pressed.pressed === "Backspace", "press-key reports the key");
    check(await post(baseUrl, token, "/api/evaluate", { script: "document.querySelector('#typed').value" }) === "abcde",
      "press-key Backspace reached the focused field");

    const typedUnicode = await post(baseUrl, token, "/api/type", { selector: "#unicode", text: "中文😀" });
    check(typedUnicode.inserted === 3, "type inserts CJK + emoji text");
    check(await post(baseUrl, token, "/api/evaluate", { script: "document.getElementById('unicode').value" }) === "中文😀",
      "type preserved CJK + emoji characters");

    const enterTyped = await post(baseUrl, token, "/api/type", { selector: "#typed", text: "!", enter: true });
    check(enterTyped.entered === true, "type reports enter");
    const pressUnsupported = await postFail(baseUrl, token, "/api/press-key", { key: "NoSuchKey" });
    check(/unsupported key/.test(pressUnsupported), `unsupported key fails: ${pressUnsupported}`);
    const typeEmpty = await postFail(baseUrl, token, "/api/type", { text: "" });
    check(/text is required/.test(typeEmpty), "type rejects empty text");

    // ---- select ----
    const selected = await post(baseUrl, token, "/api/select", { selector: "#single", value: "c" });
    check(selected.selected === true && selected.value === "c", "select returns the selected value");
    const changeCount = await post(baseUrl, token, "/api/evaluate", {
      script: "({ count: document.getElementById('change-count').textContent, value: document.getElementById('change-value').textContent })",
    });
    check(Number(changeCount.count) >= 1, "select dispatched a change event");
    check(changeCount.value === "c", "change event carried the new value");
    const selectMissing = await postFail(baseUrl, token, "/api/select", { selector: "#single", value: "zz" });
    check(/option not found/.test(selectMissing), `select rejects an unknown option: ${selectMissing}`);
    const multi = await post(baseUrl, token, "/api/select", { selector: "#multi", value: "y" });
    check(multi.selected === true && multi.value === "y", "select handles multi-select via DOM assignment");

    // ---- get_dropdown_options ----
    const options = await post(baseUrl, token, "/api/dropdown-options", { selector: "#single" });
    check(Array.isArray(options.options) && options.options.length === 3, "dropdown-options returns all options");
    check(options.options.some((o) => o.value === "c" && o.selected === true), "dropdown-options marks the selection");

    const selectedByLabel = await post(baseUrl, token, "/api/select", { selector: "#single", value: "Alpha" });
    check(selectedByLabel.selected === true && selectedByLabel.value === "a",
      "select by option label verifies the actual option value");
    const selectedBack = await post(baseUrl, token, "/api/select", { selector: "#single", value: "c" });
    check(selectedBack.selected === true && selectedBack.value === "c", "select restores the value option");

    // ---- get_element_state ----
    const state = await post(baseUrl, token, "/api/element-state", { selector: "#text" });
    check(state.exists === true && state.tag === "input", "element-state reports tag/existence");
    check(typeof state.rect.w === "number" && state.rect.w > 0, "element-state reports a rect");
    const hiddenState = await post(baseUrl, token, "/api/element-state", { selector: "#hidden-field" });
    check(hiddenState.exists === true && hiddenState.visible === false, "element-state marks display:none as invisible");
    const missingState = await post(baseUrl, token, "/api/element-state", { selector: "#nope" });
    check(missingState.exists === false, "element-state reports exists:false for a missing element");
    const disabledState = await post(baseUrl, token, "/api/element-state", { selector: "#hover-target" });
    check(disabledState.enabled === false, "element-state reports disabled controls");

    // ---- hover ----
    const hovered = await post(baseUrl, token, "/api/hover", { selector: "#hover-zone" });
    check(hovered.hovered === true, "hover reports hovered");
    check(typeof hovered.x === "number" && typeof hovered.y === "number", "hover reports the center");
    const hoverState = await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('hover-state').textContent",
    });
    check(hoverState === "hovered", "hover triggered the page mouseenter handler");
    const hoverHidden = await postFail(baseUrl, token, "/api/hover", { selector: "#hidden-field" });
    check(/not visible/.test(hoverHidden), `hover on an invisible element fails: ${hoverHidden}`);

    // ---- scroll（页面 + 容器） ----
    const scrolled = await post(baseUrl, token, "/api/scroll", { direction: "down", amount: 400 });
    check(scrolled.scrolled === true && scrolled.stable === true, "scroll reports a stable page scroll");
    check(scrolled.y > 0, "scroll moved the page down");
    await post(baseUrl, token, "/api/scroll", { direction: "up", amount: 400 });

    const container = await post(baseUrl, token, "/api/scroll", {
      selector: "#scroll-container", direction: "down", amount: 200,
    });
    check(container.y > 0, "scroll with a selector moves the container");
    const containerY = await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('scroll-container').scrollTop",
    });
    check(containerY > 0, "container scrollTop changed");
    const badDirection = await postFail(baseUrl, token, "/api/scroll", { direction: "sideways" });
    check(/unknown direction/.test(badDirection), `unknown direction fails: ${badDirection}`);

    // ---- scroll_to_element ----
    const toElement = await post(baseUrl, token, "/api/scroll-to-element", { selector: "#below-fold" });
    check(toElement.reached === true && toElement.inViewport === true, "scroll-to-element reaches the target");
    const toMissing = await postFail(baseUrl, token, "/api/scroll-to-element", { selector: "#gone" });
    check(/element not found/.test(toMissing), `scroll-to-element on a missing element fails: ${toMissing}`);
    await post(baseUrl, token, "/api/scroll", { direction: "up", amount: 5000 });

    // ---- iframe_click / iframe_fill ----
    const iframeClicked = await post(baseUrl, token, "/api/iframe-click", {
      iframeSelector: "#frame", selector: "#frame-btn",
    });
    check(iframeClicked.clicked === true, "iframe-click reports clicked");
    const frameCount = await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('frame').contentDocument.getElementById('frame-count').textContent",
    });
    check(frameCount === "1", "iframe-click reached the element inside the frame");

    const iframeFilled = await post(baseUrl, token, "/api/iframe-fill", {
      iframeSelector: "#frame", selector: "#frame-field", value: "frame-new",
    });
    check(iframeFilled.filled === true, "iframe-fill reports filled");
    const frameValue = await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('frame').contentDocument.getElementById('frame-field').value",
    });
    check(frameValue === "frame-new", "iframe-fill replaced the value inside the frame");

    const iframeMissing = await postFail(baseUrl, token, "/api/iframe-click", {
      iframeSelector: "#no-frame", selector: "#frame-btn",
    });
    check(/iframe not found/.test(iframeMissing), `iframe-click on a missing iframe fails: ${iframeMissing}`);
    const iframeNoSelector = await postFail(baseUrl, token, "/api/iframe-fill", {
      iframeSelector: "#frame", selector: "#frame-missing", value: "x",
    });
    check(/element not found/.test(iframeNoSelector), `iframe-fill on a missing element fails: ${iframeNoSelector}`);

    await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('frame-cover').style.display = 'block'; null",
    });
    const iframeCovered = await postFail(baseUrl, token, "/api/iframe-click", {
      iframeSelector: "#frame", selector: "#frame-btn",
    });
    check(/element is covered at its center/.test(iframeCovered), `iframe-click refuses a top-level cover: ${iframeCovered}`);
    await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('frame-cover').style.display = 'none'; null",
    });
    const iframeDisabled = await postFail(baseUrl, token, "/api/iframe-click", {
      iframeSelector: "#frame", selector: "#frame-disabled",
    });
    check(/element is disabled, click not dispatched/.test(iframeDisabled), `iframe-click refuses a disabled target: ${iframeDisabled}`);

    // ---- get_visible_html ----
    const html = await post(baseUrl, token, "/api/visible-html", { selector: "#long" });
    check(String(html.html).includes("visible marker"), "visible-html returns the element markup");
    const defaultHtml = await post(baseUrl, token, "/api/visible-html", {});
    check(!String(defaultHtml.html).includes("p2-console-marker"), "visible-html removes scripts by default");
    check(String(defaultHtml.html).includes("comment-kept"), "visible-html keeps comments by default");
    const noComments = await post(baseUrl, token, "/api/visible-html", { removeComments: true });
    check(!String(noComments.html).includes("comment-kept"), "visible-html can strip comments");
    const truncated = await post(baseUrl, token, "/api/visible-html", { maxLength: 40 });
    check(truncated.truncated === true && String(truncated.html).length === 40, "visible-html truncates at maxLength");
    const htmlMissing = await postFail(baseUrl, token, "/api/visible-html", { selector: "#nope" });
    check(/element not found/.test(htmlMissing), `visible-html on a missing element fails: ${htmlMissing}`);

    // ---- upload_file ----
    const uploaded = await post(baseUrl, token, "/api/upload-file", {
      selector: "#file", filePath: fixturePath,
    });
    check(uploaded.uploaded === true, "upload-file reports uploaded");
    const uploadedName = await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('file').files[0] ? document.getElementById('file').files[0].name : null",
    });
    check(uploadedName === "p2-input.html", "upload-file attached the expected file");
    const uploadMissing = await postFail(baseUrl, token, "/api/upload-file", {
      selector: "#file", filePath: join(root, "no-such-file.txt"),
    });
    check(/file not found/.test(uploadMissing), `upload-file on a missing file fails: ${uploadMissing}`);

    const outsideDir = mkdtempSync(join(tmpdir(), "bt-p2-outside-"));
    const outsideFile = join(outsideDir, "outside.txt");
    writeFileSync(outsideFile, "outside");
    try {
      const uploadOutside = await postFail(baseUrl, token, "/api/upload-file", {
        selector: "#file", filePath: outsideFile,
      });
      check(/outside the allowed directories/.test(uploadOutside),
        `upload-file rejects a path outside the workspace/tmp roots: ${uploadOutside}`);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // ---- get_accessibility_tree ----
    const ax = await post(baseUrl, token, "/api/accessibility", { selector: "#ax-root" });
    const flat = JSON.stringify(ax);
    check(String(ax.role || "").length > 0, "accessibility returns a role");
    check(flat.includes("AX Action") || flat.includes("AX Region"), "accessibility includes accessible names");
    const axMissing = await postFail(baseUrl, token, "/api/accessibility", { selector: "#nope" });
    check(/element not found/.test(axMissing), `accessibility on a missing element fails: ${axMissing}`);

    // ---- wait_for_selector ----
    await post(baseUrl, token, "/api/evaluate", {
      script: "setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'late'; document.body.appendChild(d); }, 150); null",
    });
    const waited = await post(baseUrl, token, "/api/wait-for-selector", { selector: "#late", timeout: 5000 });
    check(waited.found === true, "wait-for-selector finds a delayed element");
    const waitTimeout = await post(baseUrl, token, "/api/wait-for-selector", { selector: "#never", timeout: 200 });
    check(waitTimeout.found === false, "wait-for-selector returns found:false on timeout");

    const closed = await post(baseUrl, token, "/api/close", {});
    check(closed.closed === true, "close returns closed");
    const statusAfterClose = await post(baseUrl, token, "/api/status", {});
    check(statusAfterClose.open === false, "close hides the window without exiting the process");
    const closedError = await postFail(baseUrl, token, "/api/screenshot", {});
    check(/Browser is closed\. Call open_window/.test(closedError), "commands after close report the closed guidance");
    const reopened = await post(baseUrl, token, "/api/open_window", {});
    check(reopened.opened === true, "open_window reopens the closed window");
    const statusReopened = await post(baseUrl, token, "/api/status", {});
    check(statusReopened.open === true && statusReopened.ready === true, "the reopened window is ready again");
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

  console.log(`p2-batch1: ${assertions} assertions passed`);
}

main().catch((error) => {
  console.error(`p2-batch1 failed: ${error?.stack || error}`);
  process.exit(1);
});
