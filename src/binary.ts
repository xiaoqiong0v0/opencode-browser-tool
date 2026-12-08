//! 二进制分发（2.0 Electron runtime）：从 GitHub Release 下载平台 zip → 校验 → 解压 → 原子替换
//!
//! 目录布局（固定路径，就地覆盖；不按插件版本建目录，避免累积与无效重下）：
//!   `<pluginDataDir>/<triple>/electron/`                解压后的运行时目录（Electron 便携包）
//!   `<pluginDataDir>/<triple>/electron/bt-shell[.exe]`  可执行文件
//!   `<pluginDataDir>/<triple>/electron/bt-shell.version.json` 来源旁文件（tag/asset/sha256/size/…/runtime）
//!   `<pluginDataDir>/<triple>/electron.zip.part`        下载中的压缩包
//!   `<pluginDataDir>/<triple>/electron.lock`            跨进程下载锁
//!
//! 设计要点：
//! - 幂等 / 离线可用：旁文件 `runtime === "electron"`、`tag` 匹配、sha256 合法、可执行文件存在且大小与
//!   旁文件 `executableSize` 一致 → 直接 ready，**不拉 SHA256SUMS**（真正需要下载时才拉校验）
//! - 原子：下载到 `.part` → sha256 校验 → 解压到临时目录 → `rename` 替换目标目录（旧目录先改名为备份）
//! - 并发：同进程共享 Promise；跨进程用 `<triple>/electron.lock`（持有期间每 60s touch 续期，未过期则等待复用，
//!   超 10 分钟无心跳才视为陈旧锁可接管）
//! - 回退：旧 Tauri 外壳的可执行文件**不删除**；`BT_SHELL_PATH` 仍最高优先；`BT_SHELL_VERSION` 可指定旧 tag
//! - 旁文件：保留未知旧字段，新增 `runtime: "electron"` 与 `archive`
//!
//! 环境变量：BT_SHELL_PATH / BT_SHELL_NO_DOWNLOAD / BT_SHELL_DOWNLOAD_BASE / BT_SHELL_VERSION

import { spawn, spawnSync } from "child_process";
import { createHash } from "crypto";
import {
  chmodSync,
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { dirname, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { getPluginDataDir } from "./config/index.js";
import { tf } from "./i18n/index.js";
import { log } from "./logger.js";
import { sanitizeForModel } from "./util/sanitize.js";
import { extractZip } from "./util/unzip.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** 当前分发的运行时类型（写入旁文件；与旧 Tauri 外壳区分） */
export const RUNTIME = "electron" as const;
/** 默认下载根（不含 `/v<version>/<asset>`），可用 BT_SHELL_DOWNLOAD_BASE 覆盖 */
const DEFAULT_DOWNLOAD_BASE = "https://github.com/xiaoqiong0v0/opencode-browser-tool/releases/download";
/** 跨进程锁过期时间（ms）：超过则视为陈旧锁可接管 */
const LOCK_STALE_MS = 10 * 60 * 1000;
/** 持锁期间的心跳间隔（ms）：慢网下载时也持续刷新锁 mtime，避免被误判为陈旧锁 */
const LOCK_HEARTBEAT_MS = 60 * 1000;
/** 等待其它进程完成下载/解压的上限（ms） */
const WAIT_OTHER_PROCESS_MS = 60 * 1000;
/** 版本旁文件名 */
const SIDECAR_NAME = "bt-shell.version.json";
/** 运行时目录名（位于 `<pluginDataDir>/<triple>/` 下） */
const RUNTIME_DIR_NAME = "electron";
/** 解压临时目录名前缀（同 triple 目录内） */
const EXTRACT_PREFIX = ".extract-";
/** 陈旧临时目录清理阈值（ms） */
const STALE_EXTRACT_MS = 60 * 60 * 1000;

export type BinaryState = "idle" | "ready" | "downloading" | "failed" | "disabled" | "unsupported";

export interface BinaryStatus {
  state: BinaryState;
  /** 下载进度百分比（0-100；总大小未知时为 undefined） */
  progress?: number;
  /** 失败/禁用/不支持的可读原因 */
  reason?: string;
  /** 可执行文件最终路径（就绪时存在） */
  path?: string;
}

/** 来源旁文件内容（旧字段保留 + 2.0 新增 runtime/archive） */
interface VersionInfo {
  /** 二进制发布 tag（推导后，如 `v1.2.0`） */
  tag: string;
  /** 插件自身版本（便于追溯） */
  pluginVersion: string;
  /** 平台 zip 资产名（与 `archive` 同值，保留旧字段名） */
  asset: string;
  /** 压缩包 sha256（旧字段语义从 exe 变为 zip） */
  sha256: string;
  /** 压缩包字节数 */
  size: number;
  downloadedAt: string;
  sourceUrl: string;
  /** 运行时类型：2.0 固定为 `electron`；旧旁文件缺省视为不匹配 */
  runtime: typeof RUNTIME;
  /** 压缩包资产名（2.0 新增） */
  archive: string;
  /** 可执行文件名（便于诊断） */
  executable: string;
  /** 可执行文件字节数（用于识别截断/损坏，缺省视为未知） */
  executableSize: number;
  /** 旧版旁文件/未来扩展字段原样保留 */
  [key: string]: unknown;
}

interface PlatformInfo {
  triple: string;
  /** Release 上的 zip 资产名 */
  assetName: string;
  /** 可执行文件名（解压后位于运行时目录根） */
  executableName: string;
}

/** 当前平台 → Release 资产信息；不支持的平台返回 null */
export function platformInfo(): PlatformInfo | null {
  const { platform, arch } = process;
  if (platform === "win32" && arch === "x64") {
    return {
      triple: "x86_64-pc-windows-msvc",
      assetName: "bt-shell-x86_64-pc-windows-msvc.zip",
      executableName: "bt-shell.exe",
    };
  }
  if (platform === "linux" && arch === "x64") {
    return {
      triple: "x86_64-unknown-linux-gnu",
      assetName: "bt-shell-x86_64-unknown-linux-gnu.zip",
      executableName: "bt-shell",
    };
  }
  return null;
}

/** 插件自身版本（读包元数据；不受 BT_SHELL_VERSION 影响） */
export function pluginVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "..", "package.json"), "utf-8"));
    if (pkg?.version) return String(pkg.version);
  } catch {
    // 忽略：回退占位版本
  }
  return "0.0.0";
}

/**
 * 二进制发布版本：取插件版本的 `<major>.<minor>.0`（忽略预发布/构建元数据）。
 *
 * 版本策略：二进制产物**只挂在 `x.Y.0` 的 Release 上** —— 动了运行时升中间位(minor)并发新包；
 * 只改插件升末位(patch)，沿用同一二进制 tag。故插件需由自身版本推导二进制 tag：
 * `1.2.1 → 1.2.0`、`1.3.0 → 1.3.0`、`1.3.0-beta.1 → 1.3.0`、`2.0.5 → 2.0.0`。
 */
export function binaryReleaseVersion(version: string): string {
  const m = String(version).trim().match(/^v?(\d+)\.(\d+)(?:\.\d+)?/);
  if (!m) return "0.0.0";
  return `${m[1]}.${m[2]}.0`;
}

/**
 * 实际要拉取的二进制发布版本：
 * - `BT_SHELL_VERSION` 显式指定时**原样使用**（不做归 0 推导；形如 `1.2.0`，不带 `v`）
 * - 否则由插件版本推导（`binaryReleaseVersion`）
 */
export function binaryVersion(): string {
  const env = process.env.BT_SHELL_VERSION?.trim();
  if (env) return env;
  return binaryReleaseVersion(pluginVersion());
}

/** 二进制发布 tag：`v<binaryVersion>` */
export function binaryTag(): string {
  return `v${binaryVersion()}`;
}

/** Release 下载根（含推导后的二进制版本）：`<base>/v<major>.<minor>.0` */
function releaseBase(): string {
  const base = (process.env.BT_SHELL_DOWNLOAD_BASE?.trim() || DEFAULT_DOWNLOAD_BASE).replace(/\/+$/, "");
  return `${base}/v${binaryVersion()}`;
}

/** 本地 triple 目录名（不支持平台时用 `${platform}-${arch}` 占位） */
function localTriple(): string {
  return platformInfo()?.triple ?? `${process.platform}-${process.arch}`;
}

/** 运行时目录：`<pluginDataDir>/<triple>/electron` */
export function cachedRuntimeDir(): string {
  return resolve(getPluginDataDir(), localTriple(), RUNTIME_DIR_NAME);
}

/** 固定可执行文件路径：`<pluginDataDir>/<triple>/electron/bt-shell[.exe]` */
export function cachedBinaryPath(): string {
  const name = platformInfo()?.executableName ?? (process.platform === "win32" ? "bt-shell.exe" : "bt-shell");
  return resolve(cachedRuntimeDir(), name);
}

/** 版本旁文件路径（与可执行文件同目录） */
export function cachedSidecarPath(): string {
  return resolve(cachedRuntimeDir(), SIDECAR_NAME);
}

/** 旧 Tauri 外壳的旁文件路径（仅用于迁移旧字段，不再写入） */
function legacySidecarPath(): string {
  return resolve(getPluginDataDir(), localTriple(), SIDECAR_NAME);
}

/** 压缩包下载目标：`<pluginDataDir>/<triple>/electron.zip.part` */
function partPath(): string {
  return resolve(getPluginDataDir(), localTriple(), `${RUNTIME_DIR_NAME}.zip.part`);
}

/** 跨进程锁：`<pluginDataDir>/<triple>/electron.lock`（不在运行时目录内，替换目录不影响锁） */
function lockPath(): string {
  return resolve(getPluginDataDir(), localTriple(), `${RUNTIME_DIR_NAME}.lock`);
}

/** 供外部（工具提示/诊断）使用：运行时三元组/资产/下载 URL/缓存路径 */
export function getBinaryInfo() {
  const info = platformInfo();
  if (!info) return null;
  const path = cachedBinaryPath();
  return {
    pluginVersion: pluginVersion(),
    version: binaryVersion(),
    tag: binaryTag(),
    runtime: RUNTIME,
    triple: info.triple,
    assetName: info.assetName,
    executableName: info.executableName,
    url: `${releaseBase()}/${info.assetName}`,
    sumsUrl: `${releaseBase()}/SHA256SUMS`,
    path,
    installDir: cachedRuntimeDir(),
    sidecarPath: cachedSidecarPath(),
  };
}

// ---- 状态机 ----
let current: BinaryStatus = { state: "idle", path: undefined };
/** 同进程内共享的下载 Promise（并发只下载一次） */
let inflight: Promise<void> | null = null;

export function getBinaryStatus(): BinaryStatus {
  return { ...current };
}

function setStatus(next: BinaryStatus): void {
  // reason 会经 describeBinaryStatus 回流模型：写入状态时先脱敏（保留错误分类信息，去掉本机路径）
  current = next.reason ? { ...next, reason: sanitizeForModel(next.reason) } : next;
}

/** 触发后台下载（幂等；fire-and-forget，失败不抛出） */
export function startDownload(): void {
  if (inflight) return;
  if (current.state === "ready" || current.state === "disabled" || current.state === "unsupported") return;
  inflight = doDownload()
    .catch(() => {
      // 失败原因已写入状态；这里吞掉，避免影响调用方（opencode 启动）
    })
    .finally(() => {
      inflight = null;
    });
}

/** 等待二进制就绪或超时（不无限等待）；超时返回当前状态 */
export async function ensureBinary(timeoutMs = 20000): Promise<BinaryStatus> {
  startDownload();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const s = getBinaryStatus();
    if (s.state !== "idle" && s.state !== "downloading") return s;
    await sleep(200);
  }
  return getBinaryStatus();
}

/**
 * 就绪状态的可读提示文案（供工具在未就绪时返回）
 * 约定：输出**不含任何本机绝对路径**（路径只进插件日志，不回流模型上下文）
 */
export function describeBinaryStatus(s: BinaryStatus): string {
  let raw: string;
  switch (s.state) {
    case "ready":
      raw = tf("bin.ready");
      break;
    case "downloading":
      raw = tf("bin.downloading", { progress: s.progress ?? 0 });
      break;
    case "failed":
      raw = tf("bin.failed", { reason: s.reason ?? "unknown" });
      break;
    case "disabled":
      raw = tf("bin.disabled");
      break;
    case "unsupported":
      raw = tf("bin.unsupported", { reason: s.reason ?? `${process.platform}/${process.arch}` });
      break;
    default:
      raw = tf("bin.not_ready");
      break;
  }
  return sanitizeForModel(raw);
}

// ---- 下载主流程 ----
async function doDownload(): Promise<void> {
  const finalPath = cachedBinaryPath();
  if (process.env.BT_SHELL_NO_DOWNLOAD === "1") {
    setStatus({ state: "disabled", reason: "BT_SHELL_NO_DOWNLOAD=1", path: finalPath });
    return;
  }
  const info = platformInfo();
  if (!info) {
    setStatus({ state: "unsupported", reason: `${process.platform}/${process.arch}`, path: finalPath });
    return;
  }

  const installDir = cachedRuntimeDir();
  const part = partPath();
  const lock = lockPath();
  const tag = binaryTag();
  const sourceUrl = `${releaseBase()}/${info.assetName}`;
  const tripleDir = dirname(installDir);
  mkdirSync(tripleDir, { recursive: true });
  cleanupStaleExtracts(tripleDir);
  cleanupStaleBackups(tripleDir, STALE_EXTRACT_MS);
  setStatus({ state: "downloading", progress: 0, path: finalPath });

  // 1) 离线短路：旁文件齐全 + 可执行文件存在且大小匹配 → 直接 ready，**不拉 SHA256SUMS**
  //    （SUMS 只在真正需要下载时校验；离线/镜像不可达不影响已安装实例）
  const local = readSidecar(cachedSidecarPath());
  if (local && localInstallReady(local, tag, finalPath)) {
    ensureSidecar(info, String(local.sha256), tag, sourceUrl, sidecarArchiveSize(), local);
    setStatus({ state: "ready", path: finalPath });
    return;
  }

  // 2) 需要下载/重新校验时才拉 SHA256SUMS（取不到即失败，不跳过校验）
  let sumsText: string;
  try {
    sumsText = await fetchText(`${releaseBase()}/SHA256SUMS`);
  } catch (e) {
    const hint = notFoundHint(tag, e);
    setStatus({
      state: "failed",
      reason: `无法获取 SHA256SUMS（不跳过校验）：${errMsg(e)}${hint ? `；${hint}` : ""}`,
      path: finalPath,
    });
    return;
  }
  const expected = parseSums(sumsText, info.assetName);
  if (!expected) {
    setStatus({ state: "failed", reason: `SHA256SUMS 中未找到 ${info.assetName}`, path: finalPath });
    return;
  }

  // 3) 幂等：旁文件 sha/tag/runtime 与远端一致且可执行文件大小匹配 → 跳过（不抢锁、不重下）
  if (isInstalled(expected, tag, finalPath)) {
    ensureSidecar(info, expected, tag, sourceUrl, sidecarArchiveSize());
    setStatus({ state: "ready", path: finalPath });
    return;
  }

  // 4) 跨进程锁：抢不到则等其它进程完成下载/解压
  if (!acquireLock(lock)) {
    const ok = await waitForValidInstall(expected, tag, finalPath, WAIT_OTHER_PROCESS_MS);
    if (ok) {
      ensureSidecar(info, expected, tag, sourceUrl, sidecarArchiveSize());
      setStatus({ state: "ready", path: finalPath });
    } else {
      setStatus({ state: "failed", reason: "等待其它进程下载超时（可删除 .lock 后重试）", path: finalPath });
    }
    return;
  }

  // 持锁即独占：把上次崩溃留下的 `.old-*` 备份目录一并清掉
  cleanupStaleBackups(tripleDir, 0);
  // 下载/解压期间持续 touch 锁：慢网超过 10 分钟也不会被其它进程当成陈旧锁接管
  const heartbeat = startLockHeartbeat(lock);
  let tempDir: string | null = null;
  try {
    safeUnlink(part);
    await downloadTo(sourceUrl, part, (p) => setStatus({ state: "downloading", progress: p, path: finalPath }));
    const got = sha256File(part);
    if (got !== expected) {
      safeUnlink(part);
      setStatus({
        state: "failed",
        reason: `sha256 校验失败：期望 ${expected.slice(0, 12)}… 实际 ${got.slice(0, 12)}…`,
        path: finalPath,
      });
      return;
    }
    const size = statSync(part).size;
    setStatus({ state: "downloading", progress: 100, path: finalPath });
    // 替换会删掉旧运行时目录（含旧旁文件）：先读出来，稍后保留未知旧字段
    const previousSidecar = readSidecar(cachedSidecarPath());

    // 5) 解压到临时目录 → 找到可执行文件所在根 → 原子替换
    tempDir = resolve(tripleDir, `${EXTRACT_PREFIX}${process.pid}-${Date.now()}`);
    rmSync(tempDir, { recursive: true, force: true });
    await extractZip(part, tempDir);
    const bundleRoot = locateBundleRoot(tempDir, info.executableName);
    if (!bundleRoot) throw new Error(`解压后未找到可执行文件 ${info.executableName}`);
    replaceRuntimeDir(bundleRoot, installDir, tempDir);
    tempDir = null;
    if (process.platform !== "win32") {
      try {
        chmodSync(finalPath, 0o755);
      } catch {}
    }
    ensureSidecar(info, expected, tag, sourceUrl, size, previousSidecar);
    setStatus({ state: "ready", path: finalPath });
  } catch (e) {
    const hint = notFoundHint(tag, e);
    setStatus({ state: "failed", reason: `${errMsg(e)}${hint ? `；${hint}` : ""}`, path: finalPath });
  } finally {
    clearInterval(heartbeat);
    safeUnlink(part);
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    releaseLock(lock);
  }
}

// ---- 安装检查 / 原子替换 ----
/** 读取旁文件（坏 JSON 返回 null） */
function readSidecar(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 可执行文件是否与旁文件记录一致（存在、非空、大小精确匹配）。
 * 旁文件缺 `executableSize`（旧版 electron 旁文件）视为不可信 → 不判就绪，走校验/重下补齐。
 */
function executableMatches(sidecar: Record<string, unknown>, executable: string): boolean {
  const declared = Number(sidecar.executableSize);
  if (!Number.isFinite(declared) || declared <= 0) return false;
  try {
    const stat = statSync(executable);
    return stat.isFile() && stat.size === declared;
  } catch {
    return false;
  }
}

/** 离线可用：旁文件 runtime/tag/sha 合法 + 可执行文件大小匹配（不需要访问远端）。 */
function localInstallReady(sidecar: Record<string, unknown>, tag: string, executable: string): boolean {
  return (
    sidecar.runtime === RUNTIME &&
    sidecar.tag === tag &&
    typeof sidecar.sha256 === "string" &&
    /^[0-9a-f]{64}$/i.test(sidecar.sha256) &&
    executableMatches(sidecar, executable)
  );
}

/** 运行时是否已就绪：旁文件 runtime/sha/tag 匹配且可执行文件大小匹配 */
function isInstalled(expectedSha: string, tag: string, executable: string): boolean {
  const sidecar = readSidecar(cachedSidecarPath());
  if (!sidecar) return false;
  return (
    sidecar.runtime === RUNTIME &&
    sidecar.sha256 === expectedSha &&
    sidecar.tag === tag &&
    typeof sidecar.asset === "string" &&
    executableMatches(sidecar, executable)
  );
}

/** 解包根目录定位：可执行文件所在目录（electron-builder zip 可能带一层顶层目录） */
function locateBundleRoot(tempDir: string, executableName: string): string | null {
  const direct = resolve(tempDir, executableName);
  if (existsSync(direct)) return tempDir;
  let found: string | null = null;
  const walk = (dir: string): void => {
    if (found) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = resolve(dir, entry.name);
      if (entry.isFile() && entry.name === executableName) {
        found = dir;
        return;
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(tempDir);
  return found;
}

/**
 * 用解压结果替换运行时目录。
 *
 * Windows 上目标目录内的可执行文件被占用时改名会失败：明确报错，不做半吊子覆盖。
 * 顺序：旧目录 → 备份名；新目录 → 目标名；失败回滚备份；成功后删除备份。
 */
function replaceRuntimeDir(sourceDir: string, targetDir: string, tempRoot: string): void {
  const backup = `${targetDir}.old-${process.pid}-${Date.now()}`;
  let backedUp = false;
  if (existsSync(targetDir)) {
    try {
      renameSync(targetDir, backup);
      backedUp = true;
    } catch (e) {
      throw new Error(`无法替换运行时目录（可能有 bt-shell 正在运行，请先关闭）：${errMsg(e)}`);
    }
  }
  try {
    renameSync(sourceDir, targetDir);
  } catch (e) {
    if (backedUp) {
      try {
        renameSync(backup, targetDir);
      } catch {}
    }
    throw new Error(`无法启用新运行时目录：${errMsg(e)}`);
  }
  if (backedUp) {
    try {
      rmSync(backup, { recursive: true, force: true });
    } catch (e) {
      // 新运行时已生效；残留备份由下次启动的 cleanupStaleBackups 兜底
      log.error(`[bt-shell] 删除旧运行时备份失败（新目录已生效）：${errMsg(e)}`);
    }
  }
  // source 若嵌套在临时根下，临时根里的残留由调用方 finally 清理
  if (sourceDir !== tempRoot) rmSync(tempRoot, { recursive: true, force: true });
}

/** 清理崩溃遗留的解压临时目录（仅匹配前缀且足够旧） */
function cleanupStaleExtracts(tripleDir: string): void {
  let entries;
  try {
    entries = readdirSync(tripleDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(EXTRACT_PREFIX)) continue;
    const full = resolve(tripleDir, entry.name);
    try {
      if (Date.now() - statSync(full).mtimeMs > STALE_EXTRACT_MS) {
        rmSync(full, { recursive: true, force: true });
        log.info(`[bt-shell] removed stale extract dir ${full}`);
      }
    } catch {}
  }
}

/**
 * 清理遗留的运行时备份目录（`electron.old-<pid>-<ts>`）。
 * `minAgeMs` 用来避免早期清理碰到其它进程正在替换中的备份；持锁后传 0 全清。
 */
function cleanupStaleBackups(tripleDir: string, minAgeMs: number): void {
  let entries;
  try {
    entries = readdirSync(tripleDir, { withFileTypes: true });
  } catch {
    return;
  }
  const prefix = `${RUNTIME_DIR_NAME}.old-`;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const full = resolve(tripleDir, entry.name);
    try {
      if (minAgeMs > 0 && Date.now() - statSync(full).mtimeMs < minAgeMs) continue;
      rmSync(full, { recursive: true, force: true });
      log.info(`[bt-shell] removed stale runtime backup ${full}`);
    } catch (e) {
      log.error(`[bt-shell] 清理旧运行时备份失败：${errMsg(e)}`);
    }
  }
}

/** 文件字节数（不存在/不可读返回 0）。 */
function fileSize(path: string): number {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/** 旁文件里的压缩包大小（幂等短路时无法从已删除的 zip 取，回退 0） */
function sidecarArchiveSize(): number {
  const sidecar = readSidecar(cachedSidecarPath());
  const size = Number(sidecar?.size);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

/**
 * 写版本旁文件。
 * - 保留已有旁文件（新路径优先、旧 Tauri 旁文件兜底）里的未知字段
 * - `runtime` 固定写 `electron`；`archive`/`executable` 为 2.0 新增
 * - 已存在且关键字段全同则不重写（避免无谓改 mtime）
 */
function ensureSidecar(
  info: PlatformInfo,
  sha256: string,
  tag: string,
  sourceUrl: string,
  archiveBytes?: number,
  preserved?: Record<string, unknown> | null,
): void {
  const target = cachedSidecarPath();
  try {
    const prev = readSidecar(target) ?? preserved ?? readSidecar(legacySidecarPath()) ?? {};
    const previous = prev as Record<string, unknown>;
    const executableBytes = fileSize(cachedBinaryPath());
    if (
      previous.runtime === RUNTIME &&
      previous.sha256 === sha256 &&
      previous.asset === info.assetName &&
      previous.tag === tag &&
      executableBytes > 0 &&
      Number(previous.executableSize) === executableBytes
    ) {
      return;
    }
    const version: VersionInfo = {
      ...previous,
      tag,
      pluginVersion: pluginVersion(),
      asset: info.assetName,
      sha256,
      size: archiveBytes && archiveBytes > 0 ? archiveBytes : Number(previous.size) || 0,
      downloadedAt: new Date().toISOString(),
      sourceUrl,
      runtime: RUNTIME,
      archive: info.assetName,
      executable: info.executableName,
      executableSize: executableBytes > 0 ? executableBytes : Number(previous.executableSize) || 0,
    };
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(version, null, 2), "utf-8");
    log.info(`[bt-shell] 写入版本旁文件 ${target}`);
  } catch (e) {
    log.error(`[bt-shell] 写入版本旁文件失败：${errMsg(e)}`);
  }
}

// ---- 下载实现：curl 优先（自动遵循系统代理），回退 fetch ----
let curlChecked = false;
let curlOk = false;
function curlAvailable(): boolean {
  if (!curlChecked) {
    curlChecked = true;
    try {
      curlOk = spawnSync("curl", ["--version"], { stdio: "ignore" }).status === 0;
    } catch {
      curlOk = false;
    }
  }
  return curlOk;
}

/**
 * 下载：fetch 优先（异步、可测），失败再回退系统 curl（代理环境）。
 * 回退前清理失败的半截文件，避免 curl 追加写坏包。
 */
async function downloadTo(url: string, dest: string, onProgress: (p?: number) => void): Promise<void> {
  try {
    return await downloadWithFetch(url, dest, onProgress);
  } catch (e) {
    safeUnlink(dest);
    if (curlAvailable()) return downloadWithCurl(url, dest, onProgress);
    throw e;
  }
}

/** 用系统 curl 下载（curl 自动读取 HTTPS_PROXY/HTTP_PROXY/NO_PROXY 并跟随重定向） */
async function downloadWithCurl(url: string, dest: string, onProgress: (p?: number) => void): Promise<void> {
  const total = curlContentLength(url);
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn("curl", ["-L", "--fail", "--silent", "--show-error", "-o", dest, url], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    const timer = setInterval(() => {
      try {
        const size = statSync(dest).size;
        onProgress(total ? Math.min(100, Math.floor((size * 100) / total)) : undefined);
      } catch {
        // .part 尚未创建
      }
    }, 200);
    child.on("error", (e) => {
      clearInterval(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearInterval(timer);
      if (code === 0) resolvePromise();
      else reject(new Error(`curl exit ${code}: ${stderr.trim() || "下载失败"}`));
    });
  });
}

/** HEAD 取 Content-Length（取不到返回 undefined；进度仍可降级为未知） */
function curlContentLength(url: string): number | undefined {
  try {
    const r = spawnSync("curl", ["-sIL", url], { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) return undefined;
    let total: number | undefined;
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^content-length:\s*(\d+)/i);
      if (m) {
        const n = Number(m[1]);
        if (n > 0) total = n;
      }
    }
    return total;
  } catch {
    return undefined;
  }
}

async function downloadWithFetch(url: string, dest: string, onProgress: (p?: number) => void): Promise<void> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const total = Number(res.headers.get("content-length") || 0) || undefined;
  const out = createWriteStream(dest);
  const reader = res.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.length;
        out.write(Buffer.from(value));
        onProgress(total ? Math.min(100, Math.floor((received * 100) / total)) : undefined);
      }
    }
  } finally {
    await new Promise<void>((r) => out.end(() => r()));
  }
}

/** 取文本：fetch 优先（无代理时直连）；失败回退 curl（代理环境） */
async function fetchText(url: string): Promise<string> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.text();
  } catch (e) {
    if (curlAvailable()) return curlText(url);
    throw e;
  }
}

function curlText(url: string): string {
  const r = spawnSync("curl", ["-sL", "--fail", url], { encoding: "utf-8", maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`curl exit ${r.status}: ${(r.stderr || "").trim() || "fetch failed"}`);
  return r.stdout || "";
}

// ---- 校验/锁/工具 ----
/** 计算文件 sha256（hex，流式读取，避免大文件占内存） */
function sha256File(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  const buf = Buffer.alloc(1024 * 256);
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** 从 SHA256SUMS 解析目标资产的 sha256；找不到返回 null */
function parseSums(text: string, assetName: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m && m[2].trim() === assetName) return m[1].toLowerCase();
  }
  return null;
}

/** 抢占跨进程锁（原子创建）；陈旧锁可接管；失败返回 false（表示其它进程在下载） */
function acquireLock(lock: string): boolean {
  try {
    writeFileSync(lock, `${process.pid} ${Date.now()}`, { flag: "wx" });
    return true;
  } catch (e: any) {
    if (e?.code !== "EEXIST") return true; // 其它错误不阻塞下载
    try {
      const age = Date.now() - statSync(lock).mtimeMs;
      if (age > LOCK_STALE_MS) {
        unlinkSync(lock);
        return acquireLock(lock);
      }
    } catch {
      // 锁文件刚被删除等：重试一次
      return acquireLock(lock);
    }
    return false;
  }
}

/**
 * 持锁期间周期性刷新锁文件 mtime（心跳）。
 * 慢网下载可远超 LOCK_STALE_MS；没有心跳时其它进程会把仍然有效的锁当陈旧锁接管。
 */
function startLockHeartbeat(lock: string): NodeJS.Timeout {
  const timer = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(lock, now, now);
    } catch (e) {
      // 锁被外部删除时不重建（可能是人为清理）；继续下载，最终 releaseLock 兜底
      log.error(`[bt-shell] 刷新下载锁失败：${errMsg(e)}`);
    }
  }, LOCK_HEARTBEAT_MS);
  timer.unref();
  return timer;
}

function releaseLock(lock: string): void {
  safeUnlink(lock);
}

/** 等待其它进程把运行时装好（轮询旁文件 + 可执行文件） */
async function waitForValidInstall(expected: string, tag: string, executable: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isInstalled(expected, tag, executable)) return true;
    await sleep(300);
  }
  return false;
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {}
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Release/资产不存在（HTTP 404 / curl exit 22）时的针对性提示 */
function notFoundHint(tag: string, e: unknown): string {
  const m = errMsg(e).toLowerCase();
  const notFound = m.includes("404") || m.includes("curl exit 22") || m.includes("not found");
  if (!notFound) return "";
  return tf("bin.release_not_found", { tag });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---- 独立运行：`node dist/binary.js [--timeout=ms]`〔便于测试〕----
const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const arg = process.argv.find((a) => a.startsWith("--timeout="));
  const timeout = arg ? Number(arg.split("=")[1]) : 20000;
  startDownload();
  ensureBinary(Number.isFinite(timeout) ? timeout : 20000).then((s) => {
    console.log(JSON.stringify(s, null, 2));
    process.exit(s.state === "ready" || s.state === "disabled" || s.state === "unsupported" ? 0 : 1);
  });
}
