#!/usr/bin/env node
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
const fixturePath = join(here, "fixtures", "p1.html");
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
    signal: AbortSignal.timeout(5000),
  });
  const json = await response.json();
  if (!json.success) {
    throw new Error(`${path} failed: ${json.error || "unknown error"} (HTTP ${response.status})`);
  }
  return json.data;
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
  // 始终重建，保证直接执行本脚本时不会用到过期 bundle。
  const build = spawnSync(process.execPath, [join(root, "electron", "build.mjs")], { stdio: "inherit", cwd: root });
  if (build.status !== 0) throw new Error("electron build failed");

  const electronPath = require("electron");
  if (typeof electronPath !== "string") throw new Error("electron binary path is unavailable");

  const fixtureServer = createServer((req, res) => {
    if (req.url === "/p1.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(readFileSync(fixturePath));
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  const fixturePort = await listen(fixtureServer);
  const fixtureUrl = `http://127.0.0.1:${fixturePort}/p1.html`;
  const port = await freePort();
  const token = `p1-smoke-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p1-e2e-"));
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
      "p1-smoke",
    ],
    {
      cwd: root,
      env: { ...process.env, BT_P1_OVERLAY_SELFTEST: "1", ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  try {
    const initialStatus = await waitFor(
      async () => {
        const status = await post(baseUrl, token, "/api/status", {}).catch(() => null);
        return status && status.open && status.ready ? status : null;
      },
      30_000,
      "instance ready",
    );
    check(initialStatus.open === true, "status.open is true");
    check(initialStatus.ready === true, "status.ready is true");
    check(initialStatus.port === port, "status.port matches the requested port");

    const noToken = await fetch(`${baseUrl}/api/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    check(noToken.status === 401, "missing token is rejected with 401");

    const badOrigin = await fetch(`${baseUrl}/api/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example", "x-bt-token": token },
      body: "{}",
    });
    check(badOrigin.status === 403, "non-whitelisted origin is rejected with 403");

    const preflight = await fetch(`${baseUrl}/api/status`, {
      method: "OPTIONS",
      headers: { Origin: "bt-ui://app", "Access-Control-Request-Method": "POST" },
    });
    check(preflight.status === 204, "allowed origin preflight returns 204");
    check(preflight.headers.get("access-control-allow-origin") === "bt-ui://app", "preflight echoes the exact origin");

    // /api/fill 已在 P2 注册，这里用一个绝不会注册的路径验证 404 兜底。
    const unknown = await fetch(`${baseUrl}/api/no-such-command`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bt-token": token },
      body: "{}",
    });
    check(unknown.status === 404, "unregistered endpoint returns 404");
    const unknownBody = await unknown.json();
    check(unknownBody.code === "not_found", "unregistered endpoint carries not_found code");

    const navigated = await post(baseUrl, token, "/api/navigate", { url: fixtureUrl });
    check(navigated.ready === true, "navigate reports ready");
    check(String(navigated.url).includes("p1.html"), "navigate returns the target url");

    const sum = await post(baseUrl, token, "/api/evaluate", { script: "1 + 2" });
    check(sum === 3, "evaluate returns JSON value 3");

    const awaited = await post(baseUrl, token, "/api/evaluate", {
      script: "new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 20))",
    });
    check(awaited && awaited.ok === true, "evaluate awaits promises");

    const shot = await post(baseUrl, token, "/api/screenshot", {});
    check(shot.mime === "image/png", "screenshot mime is image/png");
    check(String(shot.base64).startsWith("iVBORw0K"), "screenshot bytes are PNG");

    const clicked = await post(baseUrl, token, "/api/click", { selector: "#btn" });
    check(clicked.clicked === true, "click reports clicked");
    const counter = await post(baseUrl, token, "/api/evaluate", {
      script: "document.getElementById('count').textContent",
    });
    check(counter === "1", "click reached the page element");

    const deepClick = await post(baseUrl, token, "/api/click", { selector: "#deep" });
    check(deepClick.clicked === true, "click scrolls to a nested scrollable target");

    const hiddenClick = await fetch(`${baseUrl}/api/click`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-bt-token": token },
      body: JSON.stringify({ selector: "#hidden" }),
    });
    const hiddenClickBody = await hiddenClick.json();
    check(hiddenClickBody.success === false, "click refuses a hidden target before dispatch");
    check(/target center not visible/.test(hiddenClickBody.error || ""), "hidden click error names the visible-center check");

    const text = await post(baseUrl, token, "/api/visible-text", {});
    check(String(text.text).includes("P1 Fixture"), "visible-text contains fixture heading");

    const logs = await waitFor(
      async () => {
        const data = await post(baseUrl, token, "/api/console-logs", { search: "p1-console-marker" });
        return data.total > 0 ? data : null;
      },
      5000,
      "console marker",
    );
    check(logs.items.length > 0, "console-logs returns captured console entries");
    check(String(logs.items[0].text).includes("p1-console-marker"), "console entry text matches");

    const statusAfter = await post(baseUrl, token, "/api/status", {});
    check(statusAfter.open === true && statusAfter.ready === true, "status remains ready after commands");
    check(String(statusAfter.url).includes("p1.html"), "status url tracks navigation");

    const closedSession = await post(baseUrl, token, "/api/close-session", {});
    check(closedSession.closed === true, "close-session returns closed");
    const statusStillOpen = await post(baseUrl, token, "/api/status", {});
    check(statusStillOpen.open === true, "close-session does not exit the instance");

    const overlay = await waitFor(
      () => {
        const match = stdout.match(/\[p1-overlay-selftest\] (.+)/);
        return match ? JSON.parse(match[1]) : null;
      },
      10_000,
      "overlay self-test",
    );
    check(overlay.shownHit === true, "overlay intercepts hit-testing when visible");
    check(overlay.shownVisible === true, "overlay reports visible");
    check(overlay.hiddenHitGuest === true, "overlay hidden allows hit-testing the page webview");
    check(overlay.hiddenVisible === false, "overlay reports hidden");
    check(overlay.shownPointerEvents === "auto", "overlay pointer-events is auto when visible");
    check(overlay.hiddenPointerEvents === "none", "overlay pointer-events is none when hidden");

    const closed = await post(baseUrl, token, "/api/close", {});
    check(closed.closed === true, "close returns closed");
    const statusAfterClose = await post(baseUrl, token, "/api/status", {});
    check(statusAfterClose.open === false, "close hides the window without exiting the process");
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

  console.log(`p1-smoke: ${assertions} assertions passed`);
}

main().catch((error) => {
  console.error(`p1-smoke failed: ${error?.stack || error}`);
  process.exit(1);
});
