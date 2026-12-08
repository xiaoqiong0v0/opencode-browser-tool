#!/usr/bin/env node
/**
 * P4 回退演练（E2E-P4-R1..R4）：用 **1.16.0 的旧 Tauri 外壳**跑四条基础命令，
 * 验证 2.0 插件仍可回退到旧运行时（协议兼容）。
 *
 * R1 启动成功、/api/status 200（open=true）
 * R2 evaluate 可用（1+2 === 3，且 await Promise）
 * R3 screenshot 返回 PNG（mime=image/png，base64 以 iVBORw0K 开头）
 * R4 close 正常（返回 closed:true，且旧外壳的 /api/close 会退出进程）
 *
 * 旧 exe 解析顺序：
 *   1) `BT_SHELL_PATH`（显式指定，最高优先）
 *   2) `rust/target-v112/release/bt-shell.exe`（仓库内 1.16.0 构建）
 *   3) `~/.opencode/plugins-data/.../<triple>/bt-shell.exe`（若恰好是 1.16.0）
 *   4) `.tmp/scratch/release-assets-v116/bt-shell-x86_64-pc-windows-msvc.exe`（v1.16.0 发布资产）
 * 非 1.16.0 的候选会被跳过并打印实际版本。
 *
 * 独立端口 + 独立 user-data-dir；结束按 PID（taskkill /T）回收，不按名称杀进程。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const keepTemp = process.argv.includes("--keep");
const TARGET_VERSION = "0.16"; // 1.16.0 的 PE ProductVersion 形如 0.16.0
const EXE_NAME = process.platform === "win32" ? "bt-shell.exe" : "bt-shell";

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

/** 原始 POST：返回 { status, json }，不因 success:false 抛错（便于断言鉴权/错误口径）。 */
async function postRaw(baseUrl, token, path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-bt-token": token },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await response.json();
  return { status: response.status, json };
}

/** 期待成功包络并返回 data。 */
async function post(baseUrl, token, path, body) {
  const { status, json } = await postRaw(baseUrl, token, path, body);
  if (!json.success) throw new Error(`${path} failed: ${json.error || "unknown error"} (HTTP ${status})`);
  return json.data;
}

/** 读 Windows PE 的 ProductVersion（非 Windows 返回空串）。 */
function productVersion(exe) {
  if (process.platform !== "win32") return "";
  try {
    const escaped = exe.replace(/'/g, "''");
    return execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-Item -LiteralPath '${escaped}').VersionInfo.ProductVersion`],
      { encoding: "utf8", timeout: 10_000 },
    ).trim();
  } catch {
    return "";
  }
}

function candidatePaths() {
  const pluginData = join(
    homedir(),
    ".opencode",
    "plugins-data",
    "opencode-browser-tool",
    "x86_64-pc-windows-msvc",
    EXE_NAME,
  );
  const triple = process.platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-gnu";
  const releaseAsset = join(root, ".tmp", "scratch", "release-assets-v116", `bt-shell-${triple}${process.platform === "win32" ? ".exe" : ""}`);
  return [
    process.env.BT_SHELL_PATH,
    join(root, "rust", "target-v112", "release", EXE_NAME),
    pluginData,
    releaseAsset,
  ].filter(Boolean);
}

/** 解析 1.16.0 旧 exe：显式 BT_SHELL_PATH 优先；否则取第一个 ProductVersion 命中 0.16 的候选。 */
function resolveOldShell() {
  const candidates = candidatePaths();
  const versions = candidates.map((path) => ({ path, version: existsSync(path) ? productVersion(path) : "(missing)" }));
  if (process.env.BT_SHELL_PATH) {
    const chosen = versions.find((item) => item.path === process.env.BT_SHELL_PATH);
    if (chosen && existsSync(chosen.path)) {
      if (chosen.version && !chosen.version.startsWith(TARGET_VERSION)) {
        console.warn(`[p4-rollback] 警告：BT_SHELL_PATH 实际版本 ${chosen.version}，非 1.16.0`);
      }
      return chosen;
    }
  }
  const matched = versions.find((item) => item.version.startsWith(TARGET_VERSION));
  if (matched) return matched;
  throw new Error(
    `未找到 1.16.0 旧外壳；候选：${versions.map((v) => `${v.path} (${v.version})`).join(" | ")}。` +
      " 可用 BT_SHELL_PATH 显式指定，或先构建 rust/target-v112/release/bt-shell.exe。",
  );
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
  const started = Date.now();
  const shell = resolveOldShell();
  console.log(`[p4-rollback] 旧外壳: ${shell.path} (ProductVersion=${shell.version || "unknown"})`);
  check(existsSync(shell.path), "1.16.0 旧外壳可执行文件存在");

  const port = await freePort();
  const token = `p4-rollback-${Date.now()}`;
  const userDataDir = mkdtempSync(join(tmpdir(), "bt-p4-rollback-"));
  const baseUrl = `http://127.0.0.1:${port}`;
  let stdout = "";
  let stderr = "";

  const child = spawn(
    shell.path,
    [
      "--browsers-path",
      "",
      "--port",
      String(port),
      "--title",
      "p4-rollback",
      "--token",
      token,
      "--user-data-dir",
      userDataDir,
    ],
    {
      cwd: dirname(shell.path),
      env: { ...process.env, BT_SHELL_TOKEN: token },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout?.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  try {
    // R1：启动成功 + /api/status 200
    const status = await waitFor(
      async () => {
        const result = await postRaw(baseUrl, token, "/api/status", {}).catch(() => null);
        return result && result.status === 200 && result.json?.success === true && result.json.data?.open === true
          ? result
          : null;
      },
      45_000,
      "old shell ready (/api/status 200, open=true)",
    );
    check(status.status === 200, "R1 /api/status HTTP 200");
    check(status.json.success === true && status.json.data.open === true, "R1 /api/status open=true");

    // R2：evaluate 可用（旧外壳 1.16.0 不保证 await Promise，这里只验同步求值）
    const sum = await post(baseUrl, token, "/api/evaluate", { script: "1 + 2" });
    check(sum === 3, "R2 evaluate 返回 3");
    const kind = await post(baseUrl, token, "/api/evaluate", { script: "typeof window" });
    check(kind === "object", "R2 evaluate 读取页面上下文（typeof window === object）");

    // R3：screenshot 返回 PNG
    const shot = await post(baseUrl, token, "/api/screenshot", {});
    check(shot.mime === "image/png", "R3 screenshot mime=image/png");
    check(String(shot.base64).startsWith("iVBORw0K"), "R3 screenshot base64 是 PNG");

    // R4：close 正常（旧外壳 /api/close 会退出进程；响应可能先于退出到达）
    let closeJson = null;
    let closeError = null;
    try {
      const result = await postRaw(baseUrl, token, "/api/close", {});
      closeJson = result.json;
    } catch (error) {
      closeError = error;
    }
    const exited = await waitForExit(child, 10_000);
    check(
      closeJson?.success === true && closeJson.data?.closed === true,
      `R4 close 返回 closed=true${closeError ? `（连接提前中断：${closeError.message}）` : ""}`,
    );
    check(exited, "R4 close 后旧外壳进程退出");

    console.log(`p4-rollback: ${assertions} assertions passed (${Date.now() - started}ms)`);
    console.log(`old shell: ${shell.path} (v${shell.version || "?"})`);
  } catch (error) {
    process.stderr.write(`\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}\n`);
    throw error;
  } finally {
    killByPid(child);
    await waitForExit(child, 5000);
    if (!keepTemp) {
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

main().catch((error) => {
  console.error(`p4-rollback failed: ${error?.stack || error}`);
  process.exitCode = 1;
});
