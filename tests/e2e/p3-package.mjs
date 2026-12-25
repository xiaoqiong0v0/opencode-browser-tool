#!/usr/bin/env node
// P3 分发 E2E：解压打包产物 → 用打包出的 bt-shell 起实例 → status/evaluate/navigate/screenshot + bt-ui(asar) 自检
//
// 用法：node tests/e2e/p3-package.mjs [--rebuild] [--keep]
//   --rebuild  先跑 scripts/package.mjs，避免用旧 zip 通过
// 产物必须不早于构建输入（src/electron/frontend/dist 等），否则判失败。
// 独立端口 + 独立 user-data-dir；结束按 PID（taskkill /T）回收，不按名称杀进程。
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractArtifact, findArtifact } from "../../scripts/verify-package.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const fixturePath = join(here, "fixtures", "p1.html");
const keepTemp = process.argv.includes("--keep");
const rebuild = process.argv.includes("--rebuild");

/** 递归取最新 mtime；`skipDirs` 用来排除生成物（如 electron/dist）。 */
function newestMtime(target, skipDirs = new Set(["node_modules", ".git", "release"])) {
  if (!existsSync(target)) return 0;
  const stat = statSync(target);
  if (stat.isFile()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
    newest = Math.max(newest, newestMtime(join(target, entry.name), skipDirs));
  }
  return newest;
}

/** 打包内容来源（任一处比 zip 新都说明产物过期）。 */
function buildInputsNewestMtime() {
  return Math.max(
    newestMtime(join(root, "src")),
    newestMtime(join(root, "electron"), new Set(["dist", "node_modules"])),
    newestMtime(join(root, "frontend", "dist")),
    newestMtime(join(root, "package.json")),
    newestMtime(join(root, "electron-builder.yml")),
  );
}

let assertions = 0;
function check(condition, message) {
  assert.ok(condition, message);
  assertions += 1;
}

function listen(server) {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolveListen(server.address().port);
    });
  });
}

function freePort() {
  const server = createServer();
  return listen(server).then((port) => new Promise((resolveClose) => server.close(() => resolveClose(port))));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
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
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
}

async function post(baseUrl, token, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(15000),
  });
  const json = await response.json();
  if (!json.success) throw new Error(`${path} failed: ${json.error || "unknown error"} (HTTP ${response.status})`);
  return json.data;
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

/** 在 Windows 上 taskkill 后子进程可能仍短暂持有文件：带退避地清理临时目录，失败只告警不改变测试结论。 */
async function cleanupTemp(dir, keep) {
  if (keep) {
    console.log(`kept temp: ${dir}`);
    return;
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 9) {
        console.warn(`cleanup skipped (${error instanceof Error ? error.message : String(error)}): ${dir}`);
        return;
      }
      await sleep(300);
    }
  }
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolveExit(true);
    const timer = setTimeout(() => {
      child.removeListener("exit", onExit);
      resolveExit(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolveExit(true);
    };
    child.once("exit", onExit);
  });
}

async function main() {
  if (rebuild) {
    console.log("[p3-package] --rebuild：先重新打包");
    const result = spawnSync(process.execPath, [join(root, "scripts", "package.mjs")], { stdio: "inherit" });
    if (result.status !== 0) throw new Error(`--rebuild 打包失败（exit ${result.status ?? "unknown"}）`);
  }
  const artifact = findArtifact(root);
  if (!artifact || !existsSync(artifact)) {
    throw new Error("未找到打包产物：先运行 npm run package（或加 --rebuild）");
  }
  const artifactMtime = statSync(artifact).mtimeMs;
  const inputsMtime = buildInputsNewestMtime();
  check(
    artifactMtime >= inputsMtime,
    `产物不早于构建输入（artifact ${new Date(artifactMtime).toISOString()} / inputs ${new Date(inputsMtime).toISOString()}）；加 --rebuild 重新打包`,
  );
  const temp = mkdtempSync(join(tmpdir(), "bt-p3-e2e-"));
  const extractDir = join(temp, "app");
  const userDataDir = join(temp, "user-data");
  let child = null;
  let fixtureServer = null;

  try {
    const extracted = await extractArtifact(artifact, extractDir);
    check(existsSync(extracted.executable), "解压后存在可执行文件");
    const appRoot = extracted.appRoot;

    fixtureServer = createServer((req, res) => {
      if (req.url === "/p3.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(readFileSync(fixturePath));
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });
    const fixturePort = await listen(fixtureServer);
    const fixtureUrl = `http://127.0.0.1:${fixturePort}/p3.html`;

    const port = await freePort();
    const token = `p3-package-${Date.now()}`;
    const baseUrl = `http://127.0.0.1:${port}`;

    let stdout = "";
    let stderr = "";
    child = spawn(
      extracted.executable,
      ["--port", String(port), "--token", token, "--user-data-dir", userDataDir, "--title", "p3-package"],
      {
        cwd: appRoot,
        env: { ...process.env, BT_UI_SELFTEST: "1", ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    // 1) /api/status：打包产物能起来且窗口/Driver 就绪
    const status = await waitFor(
      async () => {
        const data = await post(baseUrl, token, "/api/status", {}).catch(() => null);
        return data && data.open && data.ready ? data : null;
      },
      60_000,
      "packaged instance ready",
    );
    check(status.open === true, "打包实例 status.open=true");
    check(status.ready === true, "打包实例 status.ready=true");
    check(status.port === port, "打包实例使用指定端口");

    // 2) bt-ui:// 静态资源（asar 内）与 preload 桥：由主进程自检落盘
    const uiSelftest = await waitFor(
      () => {
        const path = join(userDataDir, "ui-selftest.json");
        return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
      },
      20_000,
      "bt-ui selftest",
    );
    check(uiSelftest.panel === true, "bt-ui://app 的 panel.html 在打包后可加载");
    check(uiSelftest.bridge === true, "preload 桥 window.bt 在打包后可用");
    check(uiSelftest.htmlStatus === 200, "bt-ui://app 返回 200");
    check(uiSelftest.scriptStatus === 200, "bt-ui://app/index.js（frontend 产物）返回 200");
    check(Number(uiSelftest.scriptBytes) > 1000, "index.js 内容已读出（非空）");
    check(uiSelftest.toolbar === true, "bt-ui://app 的工具栏 DOM 在打包后可加载");

    // 3) evaluate：页面上下文可用
    const sum = await post(baseUrl, token, "/api/evaluate", { script: "1 + 2" });
    check(sum === 3, "evaluate 返回 3");

    // 4) navigate
    const navigated = await post(baseUrl, token, "/api/navigate", { url: fixtureUrl });
    check(navigated.ready === true, "navigate 返回 ready");
    check(String(navigated.url).includes("p3.html"), "navigate 到达 fixture");

    // 5) screenshot
    const shot = await post(baseUrl, token, "/api/screenshot", {});
    check(shot.mime === "image/png", "screenshot mime 为 image/png");
    check(String(shot.base64).startsWith("iVBORw0K"), "screenshot 是 PNG 字节");

    // 打包后 preload/静态资源缺失通常会在 stderr 留下明确错误；出现即失败
    const forbidden = /Unable to load preload script|ERR_FILE_NOT_FOUND|Failed to load URL bt-ui/i;
    check(!forbidden.test(stderr), `stderr 无 preload/bt-ui 加载错误${forbidden.test(stderr) ? `：${stderr}` : ""}`);

    console.log(`p3-package: ${assertions} assertion(s) passed`);
    console.log(`artifact: ${artifact}`);
    console.log(`extracted exe: ${extracted.executable}`);
  } finally {
    if (child) {
      killByPid(child);
      await waitForExit(child, 5000);
    }
    if (fixtureServer) await new Promise((r) => fixtureServer.close(r));
    await cleanupTemp(temp, keepTemp);
  }
}

main().catch((error) => {
  console.error(`p3-package failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
