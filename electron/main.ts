import { app, type BrowserWindow } from "electron";
import { mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { AppError, BROWSER_CLOSED_MESSAGE } from "./shared/errors.js";
import { createLogger } from "./shared/logger.js";
import type { Driver } from "./shared/types.js";
import { parseArgs, resolveMediaStartup, type MediaConfigFile } from "./main/args.js";
import { registerWindowIpc } from "./main/ipc.js";
import { Lifecycle } from "./main/lifecycle.js";
import { createHostWindow } from "./main/window.js";
import { createOps, type OpsRuntime } from "./ops/index.js";
import type { UploadRoots } from "./ops/upload.js";
import { createElectronDriver } from "./driver/index.js";
import { allowMediaPermissions } from "./driver/media.js";
import { createNotifier } from "./transport/notify.js";
import { startTransport, type TransportServer } from "./transport/server.js";
import { handleUiProtocol, registerUiScheme } from "./ui/protocol.js";

// 自定义协议必须在 app ready 之前声明。
registerUiScheme();

const logger = createLogger();
const args = parseArgs(process.argv.slice(1));

if (args.userDataDir) {
  try {
    app.setPath("userData", args.userDataDir);
    mkdirSync(args.userDataDir, { recursive: true });
    // 与旧外壳兼容的排查文件；只落盘，不打印内容。
    writeFileSync(join(args.userDataDir, "bt-auth-token"), args.token, "utf8");
  } catch (error) {
    logger.warn("prepare user data dir failed", error);
  }
}

const dataDir = args.userDataDir || app.getPath("userData");
const staticDir = join(__dirname, "static");
const mediaStartup = resolveMediaStartup(args, dataDir);

/**
 * 媒体启动开关必须在窗口创建前生效（Chromium 只在进程启动时读取）。
 *
 * 音频 data 落成临时 wav 供 `--use-file-for-fake-audio-capture` 使用；
 * 视频 url 无法在启动期下载，仍启用 fake 设备（默认测试画面）。
 */
function applyMediaSwitches(media: MediaConfigFile, dir: string): void {
  // stop 表示关闭假设备；即便持久化文件残留旧格式也不能追加启动开关。
  const audio = media.audio && media.audio.kind !== "stop" ? media.audio : undefined;
  const video = media.video && media.video.kind !== "stop" ? media.video : undefined;
  if (!audio && !video) return;
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
  if (audio?.kind === "audio" && audio.data) {
    try {
      const path = join(dir, "media", "fake-audio.wav");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(audio.data, "base64"));
      app.commandLine.appendSwitch("use-file-for-fake-audio-capture", path);
    } catch (error) {
      logger.warn("write fake audio file failed", error);
    }
  }
}

applyMediaSwitches(mediaStartup, dataDir);

/**
 * upload_file 的路径边界：工作区 + 本会话插件 tmp。
 *
 * - 工作区：插件 spawn 子进程时不传 cwd，沿用 opencode 进程的工作目录（1.x 的
 *   `getAppDirectory()` 同源）；
 * - 插件 tmp：`--user-data-dir` 是会话数据目录，其下的 `tmp` 即 1.x 的
 *   `getSessionTmpDir(sid)`（未传时回落到 Electron 默认 userData/tmp）。
 */
function resolveUploadRoots(dir: string): UploadRoots {
  const workspace = process.cwd();
  return { roots: [workspace, join(dir, "tmp")], baseDir: workspace };
}

interface WindowRuntime {
  win: BrowserWindow;
  driver: Driver;
  ops: OpsRuntime;
}

let runtime: WindowRuntime | null = null;
let windowClosed = false;
let opening: Promise<WindowRuntime> | null = null;
let startupError: string | null = null;
let transport: TransportServer | null = null;
let transportStopped = false;
const notifier = createNotifier(logger);

if (args.notifyUrl) notifier.setUrl(args.notifyUrl);

const lifecycle = new Lifecycle({
  app,
  logger,
  title: args.title,
  getWindow: () => runtime?.win ?? null,
  getDriver: () => runtime?.driver ?? null,
  getPort: () => transport?.port ?? 0,
  /** 初始建窗/Driver 失败原因；/api/status 据此如实反映错误。 */
  getStartupError: () => startupError,
  // 插件从不调 /api/close-session；关闭/退出前强制落盘下载历史。
  flushDownloads: () => runtime?.ops.downloads.flush(),
  stopTransport: async () => {
    if (transportStopped) return;
    transportStopped = true;
    await transport?.stop();
  },
});

async function runOverlaySelfTest(): Promise<void> {
  const win = runtime?.win;
  if (!win || win.isDestroyed()) return;
  try {
    const result = await win.webContents.executeJavaScript("window.btHost.selfTest()", true);
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify({ error: String(error) })}\n`);
  }
}

/** 创建窗口 + Driver + Ops；失败向上抛（启动失败应显式暴露，并清掉半成品窗口）。 */
async function createRuntime(): Promise<WindowRuntime> {
  const win = createHostWindow({
    preloadPath: join(__dirname, "preload-panel.cjs"),
    title: args.title,
  });
  try {
    if (process.env.BT_P1_OVERLAY_SELFTEST === "1") {
      win.webContents.once("did-finish-load", () => {
        setTimeout(() => void runOverlaySelfTest(), 300);
      });
    }
    const driver = await createElectronDriver(win, logger, {
      defaultDirectory: join(dataDir, "downloads"),
      initialUrl: "about:blank",
    });
    const ops = createOps(
      {
        driver,
        logger,
        clock: () => Date.now(),
        defaultTimeoutMs: 15_000,
        dataDir,
      },
      {
        uploadRoots: resolveUploadRoots(dataDir),
        downloadDir: args.downloadDir?.trim() || undefined,
        media: mediaStartup,
      },
    );
    logger.info("command runtime ready");
    return { win, driver, ops };
  } catch (error) {
    // 建 Driver/Ops 失败时窗口已创建，必须销毁，避免留下无主的空窗口。
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

/** 唯一开窗入口：已开则聚焦；关闭后重建窗口与 Driver/Ops。 */
async function openWindow(): Promise<{ opened: true; focused: true }> {
  if (runtime && !runtime.win.isDestroyed()) {
    windowClosed = false;
    runtime.win.show();
    runtime.win.focus();
    return { opened: true, focused: true };
  }
  if (!opening) {
    opening = (async () => {
      windowClosed = false;
      const next = await createRuntime();
      runtime = next;
      startupError = null;
      return next;
    })().finally(() => {
      opening = null;
    });
  }
  const ready = await opening;
  ready.win.show();
  ready.win.focus();
  return { opened: true, focused: true };
}

/** 关闭窗口但不退出进程：先等启动中的建窗完成，再 flush 注入/下载并释放 Driver。 */
async function closeWindow(): Promise<void> {
  windowClosed = true;
  // 启动中的建窗必须等它落地，否则晚到的 runtime 会在 close 之后泄漏出来。
  if (opening) {
    try {
      await opening;
    } catch (error) {
      logger.warn("window open failed while closing", error);
    }
  }
  const current = runtime;
  runtime = null;
  if (!current) return;
  try {
    await current.ops.inject.flush();
  } catch (error) {
    logger.warn("flush inject batches on close failed", error);
  }
  try {
    current.ops.downloads.flush();
  } catch (error) {
    logger.warn("flush downloads on close failed", error);
  }
  try {
    await current.driver.close();
  } catch (error) {
    logger.warn("close driver failed", error);
  }
  if (!current.win.isDestroyed()) current.win.destroy();
}

app.whenReady().then(async () => {
  handleUiProtocol(staticDir);
  registerWindowIpc();
  allowMediaPermissions();

  try {
    await openWindow();
  } catch (error) {
    // 建窗失败不能把启动链一起拖死：transport 仍要启动，让 /api/status 快速反映错误。
    startupError = error instanceof Error ? error.message : String(error);
    windowClosed = true;
    logger.error("initial window open failed", error);
  }

  transport = await startTransport({
    port: args.port,
    token: args.token,
    logger,
    context: {
      status: () => lifecycle.status(),
      close: async () => {
        await closeWindow();
        return { data: { closed: true } };
      },
      openWindow: () => openWindow(),
      closeSession: async () => {
        const result = runtime?.ops.closeSession() ?? { closed: true };
        return result;
      },
      setNotifyUrl: async (body) => {
        const url = typeof body.url === "string" ? body.url : "";
        return notifier.setUrl(url);
      },
      execute: async (command, body, signal) => {
        if (windowClosed || !runtime) {
          throw new AppError("browser_closed", BROWSER_CLOSED_MESSAGE, 200);
        }
        return runtime.ops.execute(command, body, signal);
      },
    },
  });
  logger.info(`transport listening on 127.0.0.1:${transport.port}`);
}).catch((error) => {
  logger.error("startup failed", error);
  app.quit();
});

app.on("window-all-closed", () => {
  // close 命令的窗口关闭不退出进程；用户点 X 仍走完整关闭。
  if (windowClosed) return;
  void lifecycle.shutdown();
});

app.on("will-quit", () => {
  try {
    runtime?.ops.downloads.flush();
  } catch (error) {
    logger.warn("flush downloads on exit failed", error);
  }
  void (async () => {
    if (!transportStopped) {
      transportStopped = true;
      await transport?.stop().catch(() => {});
    }
  })();
});

process.on("SIGTERM", () => {
  void lifecycle.shutdown();
});
