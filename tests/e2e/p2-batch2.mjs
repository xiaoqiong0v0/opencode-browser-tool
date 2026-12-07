#!/usr/bin/env node
/**
 * P2 第二批 E2E：标签页 + 流采集 + 下载 + 剩余导航/窗口命令。
 *
 * 覆盖：list_tabs / switch_tab / new_tab / close_tab / click_and_switch_tab、
 *       console_logs（多 tab/group/phase/clear）、network_logs（status/failed/
 *       include_headers/reveal_secrets/clear）、expect_response/assert_response、
 *       downloads（完成/取消/删除/清空/持久化）、download_dir、
 *       go_back/go_forward/reload 与错误路径（无历史、非法 tab index、非法参数）。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

/** 下载列表里所有条目。 */
function itemsOf(snapshot) {
  return (snapshot?.groups ?? []).flatMap((group) => group.items ?? []);
}

function findDownload(snapshot, predicate) {
  return itemsOf(snapshot).find(predicate) ?? null;
}

/**
 * 有界轮询等待一个 completed 下载（可排除指定 id），超时则连同全部下载状态一起抛错。
 *
 * 曾出现「连跑 3 次中第 3 次在此等待超时」，单独复跑 2 次均未复现，判定为环境抖动；
 * 因此这里保留有界轮询（不无限等），失败时打印 `id:state:error` 全量快照便于后续取证。
 */
async function waitForCompletedDownload(api, label, { excludeId, timeoutMs = 15_000 } = {}) {
  return waitFor(
    async () => {
      const snapshot = await api("/api/downloads", {});
      return findDownload(snapshot, (item) => item.state === "completed" && item.id !== excludeId);
    },
    timeoutMs,
    label,
  ).catch(async (error) => {
    const snapshot = await api("/api/downloads", {}).catch(() => null);
    const summary = itemsOf(snapshot).map((item) => `${item.id}:${item.state}:${item.error ?? ""}`);
    throw new Error(`${error.message} (downloads: ${summary.join(" | ") || "none"})`);
  });
}

/** 归一化后比较两个绝对路径（Windows 大小写不敏感）。 */
function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function createFixtureServer() {
  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/p2-tabs.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(fixtures, "p2-tabs.html")));
      return;
    }
    if (url.pathname === "/p2-download.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(join(fixtures, "p2-download.html")));
      return;
    }
    if (url.pathname === "/data.json") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Test": "yes",
        "Set-Cookie": "p2secret=1; Path=/",
      });
      res.end(JSON.stringify({ ok: true, path: url.searchParams.get("from") ?? "" }));
      return;
    }
    if (url.pathname === "/file.bin") {
      const payload = Buffer.alloc(64 * 1024, 7);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(payload.length),
        "Content-Disposition": 'attachment; filename="p2-file.bin"',
      });
      res.end(payload);
      return;
    }
    if (url.pathname === "/slow.bin") {
      const total = 4 * 1024 * 1024;
      const chunk = Buffer.alloc(64 * 1024, 9);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(total),
        "Content-Disposition": 'attachment; filename="p2-slow.bin"',
      });
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed) {
          clearInterval(timer);
          return;
        }
        if (sent >= total) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(chunk);
        sent += chunk.length;
      }, 20);
      res.on("close", () => clearInterval(timer));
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
  const token = `p2-batch2-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p2b2-userdata-"));
  const downloadDir = mkdtempSync(join(tmpdir(), "bt-p2b2-downloads-"));
  const apiDownloadDir = mkdtempSync(join(tmpdir(), "bt-p2b2-downloads-set-"));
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
      "--download-dir", downloadDir,
      "--title", "p2-batch2",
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

    // ---- 标签：初始 0 基索引、导航不重载、开关标签 ----
    await api("/api/navigate", { url: `${baseFixture}/p2-tabs.html` });
    await api("/api/evaluate", { script: "window.__noReloadMarker = 42; window.__tabsMarker = 0; null" });
    const markerBefore = await api("/api/evaluate", { script: "++window.__tabsMarker" });
    check(markerBefore === 1, `the tab marker counts from one: ${markerBefore}`);
    const initialTabs = await api("/api/tabs", {});
    check(Array.isArray(initialTabs.tabs) && initialTabs.tabs.length === 1, "list_tabs returns one initial tab");
    check(String(initialTabs.tabs[0].url).includes("p2-tabs.html"), "list_tabs reports the active url");
    check(initialTabs.tabs[0].active === true, "list_tabs marks the active tab");

    const opened = await api("/api/tabs/new", { url: `${baseFixture}/p2-tabs.html?tab=2` });
    check(opened.opened === true && opened.index === 1, "new_tab returns the new 0-based index");
    const twoTabs = await api("/api/tabs", {});
    check(twoTabs.tabs.length === 2 && twoTabs.tabs[1].active === true, "new_tab activates the new tab");

    const switched = await api("/api/tabs/switch", { index: 0 });
    check(switched.switched === true && String(switched.url).includes("p2-tabs.html"), "switch_tab reports the url");
    check(await api("/api/evaluate", { script: "window.__noReloadMarker" }) === 42, "switch_tab does not reload the tab");
    const markerAfter = await api("/api/evaluate", { script: "window.__tabsMarker" });
    check(markerAfter === markerBefore, `switch_tab keeps the page counter intact: ${markerBefore} -> ${markerAfter}`);
    check(await api("/api/evaluate", { script: "++window.__tabsMarker" }) === markerBefore + 1,
      "the page counter keeps counting after switching back");
    const invalidSwitch = await apiFail("/api/tabs/switch", { index: 99 });
    check(/tab index out of range/.test(invalidSwitch), `switch_tab rejects an invalid index: ${invalidSwitch}`);

    await api("/api/tabs/switch", { index: 1 });
    const closed = await api("/api/tabs/close", { index: 1 });
    check(closed.closed === true && closed.count === 1, "close_tab closes the requested tab");
    check((await api("/api/tabs", {})).tabs.length === 1, "close_tab shrinks the tab list");
    const invalidClose = await apiFail("/api/tabs/close", { index: 5 });
    check(/tab index out of range/.test(invalidClose), `close_tab rejects an invalid index: ${invalidClose}`);

    const clickedSwitch = await api("/api/click-switch-tab", { selector: "#open-tab" });
    check(clickedSwitch.clicked === true && clickedSwitch.index === 1, "click_and_switch_tab switches to the new tab");
    check(String(clickedSwitch.url).includes("tab=2"), "click_and_switch_tab reports the new tab url");
    await api("/api/tabs/close", { index: 1 });

    // ---- 导航：无历史报错 / back-forward / reload ----
    const freshTab = await api("/api/tabs/new", { url: `${baseFixture}/p2-tabs.html?fresh=1` });
    const noHistory = await apiFail("/api/go-back", {});
    check(/no previous history entry/.test(noHistory), `go_back with no history fails clearly: ${noHistory}`);
    await api("/api/tabs/close", { index: freshTab.index });

    await api("/api/navigate", { url: `${baseFixture}/p2-tabs.html?page=2` });
    const back = await api("/api/go-back", {});
    check(back.back === true && back.ready === true, "go_back returns ready");
    check(!String(back.url).includes("page=2"), "go_back left the page=2 entry");
    const forward = await api("/api/go-forward", {});
    check(forward.forward === true && String(forward.url).includes("page=2"), "go_forward restores page=2");

    await api("/api/evaluate", { script: "window.__reloadMarker = 1; null" });
    const reloaded = await api("/api/reload", {});
    check(reloaded.ready === true, "reload waits for the document to be ready");
    check(await api("/api/evaluate", { script: "window.__reloadMarker ?? null" }) === null,
      "reload discarded the previous document state");

    // ---- console 流：多 tab/group/phase/clear ----
    const marker = await waitFor(
      async () => {
        const data = await api("/api/console-logs", { search: "p2-tabs-marker" });
        return data.total > 0 ? data : null;
      },
      10_000,
      "console marker",
    );
    check(marker.items.length > 0 && String(marker.items[0].text).includes("p2-tabs-marker"),
      "console_logs captures the page console entry");

    await api("/api/evaluate", { script: "console.log('p2-dup'); console.log('p2-dup'); null" });
    const burst = await api("/api/console-logs", { search: "p2-dup", group: "burst" });
    check(burst.total === 1 && burst.items[0].count === 2, "console burst merges adjacent duplicates");
    const noDedupe = await api("/api/console-logs", { search: "p2-dup", group: "none" });
    check(noDedupe.total === 2, "console group=none keeps each entry");

    await api("/api/evaluate", { script: "console.error('p2-error-marker'); null" });
    const errors = await api("/api/console-logs", { search: "p2-error-marker", type: "error" });
    check(errors.total === 1, "console_logs filters by level");
    const badType = await apiFail("/api/console-logs", { type: "verbose" });
    check(/unknown type/.test(badType), `console_logs rejects an unknown type: ${badType}`);
    const badPhase = await apiFail("/api/console-logs", { phase: "nope" });
    check(/invalid phase/.test(badPhase), `console_logs rejects an invalid phase: ${badPhase}`);
    const badTab = await apiFail("/api/console-logs", { tab: 9 });
    check(/tab index out of range/.test(badTab), `console_logs rejects an out-of-range tab: ${badTab}`);

    await api("/api/click", { selector: "#log-btn" });
    const clickPhase = await waitFor(
      async () => {
        const data = await api("/api/console-logs", { search: "p2-click-phase", phase: "action:click" });
        return data.total > 0 ? data : null;
      },
      5_000,
      "action phase console entry",
    );
    check(clickPhase.items[0].phase === "action:click", "console entry carries the action:<cmd> phase");

    const clearedConsole = await api("/api/console-logs", { clear: true });
    check(clearedConsole.clear === true, "console_logs reports clear");
    const afterConsoleClear = await api("/api/console-logs", {});
    check(afterConsoleClear.total === 0, "console buffer is empty after clear");

    // ---- network 流：status/failed/headers/redaction/clear ----
    const network = await waitFor(
      async () => {
        const data = await api("/api/network-logs", { search: "data.json" });
        return data.total > 0 ? data : null;
      },
      10_000,
      "network data.json",
    );
    check(network.items[0].status === 200, "network_logs reports the response status");
    const twoXX = await api("/api/network-logs", { search: "data.json", status: "2xx" });
    check(twoXX.total >= 1, "network_logs filters by status class");
    const notFound = await api("/api/network-logs", { search: "data.json", status: 404 });
    check(notFound.total === 0, "network_logs status filter excludes non-matching codes");
    const badStatus = await apiFail("/api/network-logs", { status: "9xx" });
    check(/invalid status/.test(badStatus), `network_logs rejects an invalid status: ${badStatus}`);
    const failed = await api("/api/network-logs", { failed: true });
    check(failed.items.every((item) => item.failure || item.status === 0), "network failed filter only returns failures");

    const headers = await api("/api/network-logs", { search: "data.json", includeHeaders: true });
    const headerItem = headers.items.find((item) => item.headers?.Authorization || item.headers?.authorization);
    check(!!headerItem, "network_logs include_headers returns request headers");
    check((headerItem.headers.Authorization ?? headerItem.headers.authorization) === "<redacted>",
      "network_logs redacts Authorization by default");
    check((headerItem.headers["X-Test"] ?? headerItem.headers["x-test"]) === "yes",
      "network_logs keeps non-secret headers");
    const revealed = await api("/api/network-logs", {
      search: "data.json",
      includeHeaders: true,
      revealSecrets: true,
    });
    const revealedItem = revealed.items.find((item) => item.headers?.Authorization || item.headers?.authorization);
    check((revealedItem.headers.Authorization ?? revealedItem.headers.authorization) === "Bearer fixture-secret",
      "network_logs reveal_secrets returns the original header");
    const revealWithoutInclude = await apiFail("/api/network-logs", { revealSecrets: true });
    check(/includeHeaders/.test(revealWithoutInclude), "network_logs requires include_headers for reveal_secrets");

    const clearedNetwork = await api("/api/network-logs", { clear: true });
    check(clearedNetwork.dropped >= 0, "network_logs clear returns a snapshot");
    const afterNetworkClear = await api("/api/network-logs", {});
    check(afterNetworkClear.total === 0, "network buffer is empty after clear");

    // ---- expect/assert response ----
    const expected = await api("/api/expect-response", { urlPattern: "data.json?assert=1" });
    check(expected.expected === true && expected.pattern === "data.json?assert=1", "expect_response records the pattern");
    await api("/api/evaluate", { script: "fetch('/data.json?assert=1').then(r => r.json()); null" });
    const asserted = await api("/api/assert-response", { timeout: 5_000 }, 10_000);
    check(asserted.matched === true && asserted.status === 200, "assert_response matches the buffered request");
    const missing = await api("/api/assert-response", { id: "no-such-url", timeout: 200 });
    check(missing.matched === false && /no response matched/.test(missing.error), "assert_response times out with a clear error");
    const noPattern = await api("/api/assert-response", {});
    check(noPattern.matched === false, "assert_response without a pattern reports matched:false");

    // ---- 下载：命令行目录/完成/取消/删除/清空/持久化 ----
    const cliDir = await api("/api/download-dir", {});
    check(samePath(cliDir.dir, downloadDir), `--download-dir sets the initial directory: ${cliDir.dir}`);
    check(!samePath(cliDir.defaultDir, downloadDir), "the default download directory differs from --download-dir");

    await api("/api/navigate", { url: `${baseFixture}/p2-download.html` });
    await api("/api/click", { selector: "#download" });
    const cliDownload = await waitForCompletedDownload(api, "completed download in --download-dir");
    check(samePath(dirname(cliDownload.path), downloadDir),
      `the download lands in --download-dir: ${cliDownload.path}`);
    check(existsSync(cliDownload.path) && statSync(cliDownload.path).size > 0, "completed download file exists");

    const dirInfo = await api("/api/download-dir", { set: apiDownloadDir });
    check(samePath(dirInfo.dir, apiDownloadDir) && dirInfo.persisted === true,
      "download_dir set returns the new directory");
    const dirFile = join(userDataDir, "download-dir.txt");
    check(existsSync(dirFile) && samePath(readFileSync(dirFile, "utf8").trim(), apiDownloadDir),
      "download_dir persists to download-dir.txt");
    const queriedDir = await api("/api/download-dir", {});
    check(samePath(queriedDir.dir, apiDownloadDir) && typeof queriedDir.defaultDir === "string",
      "download_dir query returns dir/defaultDir");
    const badDir = await apiFail("/api/download-dir", { set: "relative/path" });
    check(/absolute path/.test(badDir), `download_dir rejects a relative path: ${badDir}`);

    const deleted = await api("/api/downloads", { delete: cliDownload.id });
    check(deleted.deleted === true && deleted.filename === cliDownload.filename, "downloads delete reports the deleted file");
    check(!existsSync(cliDownload.path), "downloads delete removes the file from disk");
    check(findDownload(await api("/api/downloads", {}), (item) => item.id === cliDownload.id) === null,
      "downloads delete removes the record");

    await api("/api/navigate", { url: `${baseFixture}/p2-download.html` });
    await api("/api/click", { selector: "#download" });
    const secondDownload = await waitForCompletedDownload(api, "second completed download");
    check(samePath(dirname(secondDownload.path), apiDownloadDir),
      `the second download follows the set directory: ${secondDownload.path}`);
    check(secondDownload.filename === "p2-file.bin" || secondDownload.filename.startsWith("p2-file"),
      "downloads reports the saved filename");

    const historyFile = join(userDataDir, "download-history.json");
    // 历史文件在下载开始时就可能已落盘（progress 记录），必须等到 completed 记录写入。
    const persistedHistory = await waitFor(
      () => {
        if (!existsSync(historyFile)) return null;
        try {
          const items = JSON.parse(readFileSync(historyFile, "utf8"));
          if (!Array.isArray(items)) return null;
          return items.some((item) => item.id === secondDownload.id && item.state === "completed") ? items : null;
        } catch {
          return null;
        }
      },
      5_000,
      "download history persisted the completed item",
    );
    check(persistedHistory.some((item) => item.id === secondDownload.id && item.state === "completed"),
      "download-history.json persists completed items");

    await api("/api/click", { selector: "#slow" });
    const progressing = await waitFor(
      async () => {
        const snapshot = await api("/api/downloads", {});
        return findDownload(snapshot, (item) => item.state === "progress");
      },
      10_000,
      "progressing download",
    );
    const deleteInProgress = await apiFail("/api/downloads", { delete: progressing.id });
    check(/in progress/.test(deleteInProgress), `downloads delete refuses an in-progress item: ${deleteInProgress}`);
    await api("/api/downloads", { cancel: progressing.id });
    const canceled = await waitFor(
      async () => {
        const snapshot = await api("/api/downloads", {});
        return findDownload(snapshot, (item) => item.id === progressing.id && item.state === "canceled");
      },
      5_000,
      "canceled download",
    );
    check(canceled.state === "canceled", "downloads cancel marks the item canceled");

    await api("/api/navigate", { url: `${baseFixture}/p2-download.html` });
    await api("/api/click", { selector: "#download" });
    const thirdDownload = await waitForCompletedDownload(api, "third completed download", {
      excludeId: secondDownload.id,
    });
    await api("/api/click", { selector: "#slow" });
    const keptProgress = await waitFor(
      async () => {
        const snapshot = await api("/api/downloads", {});
        return findDownload(snapshot, (item) => item.state === "progress" && item.id !== progressing.id);
      },
      10_000,
      "in-progress download before clear",
    );
    const clearedDownloads = await api("/api/downloads", { clear: true });
    const keptAfterClear = findDownload(clearedDownloads, (item) => item.id === keptProgress.id);
    check(keptAfterClear?.state === "progress", "downloads clear keeps the in-progress item");
    check(findDownload(clearedDownloads, (item) => item.id === thirdDownload.id) === null,
      "downloads clear drops the completed item");
    check(itemsOf(clearedDownloads).length === 1 && itemsOf(clearedDownloads).every((item) => item.state === "progress"),
      "downloads clear keeps only in-progress items");
    await api("/api/downloads", { cancel: keptProgress.id });
    const limitInvalid = await apiFail("/api/downloads", { limit: 0 });
    check(/positive integer/.test(limitInvalid), `downloads rejects an invalid limit: ${limitInvalid}`);

    const closedApp = await api("/api/close", {});
    check(closedApp.closed === true, "close returns closed");
    const statusAfterClose = await api("/api/status", {});
    check(statusAfterClose.open === false, "close hides the window without exiting the process");
    const closedError = await apiFail("/api/evaluate", { script: "1" });
    check(/Browser is closed\. Call open_window/.test(closedError), "commands after close report the closed guidance");
    const reopened = await api("/api/open_window", {});
    check(reopened.opened === true, "open_window reopens the closed window");
    const statusReopened = await api("/api/status", {});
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
      try {
        rmSync(downloadDir, { recursive: true, force: true });
      } catch {}
      try {
        rmSync(apiDownloadDir, { recursive: true, force: true });
      } catch {}
    }
  }

  console.log(`p2-batch2: ${assertions} assertions passed`);
}

main().catch((error) => {
  console.error(`p2-batch2 failed: ${error?.stack || error}`);
  process.exit(1);
});
