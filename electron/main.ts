import { app, type BrowserWindow } from "electron";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { AppError } from "./shared/errors.js";
import { createLogger } from "./shared/logger.js";
import type { Driver } from "./shared/types.js";
import { parseArgs } from "./main/args.js";
import { registerWindowIpc } from "./main/ipc.js";
import { Lifecycle } from "./main/lifecycle.js";
import { createHostWindow } from "./main/window.js";
import { createOps, type OpsRuntime } from "./ops/index.js";
import type { UploadRoots } from "./ops/upload.js";
import { createElectronDriver } from "./driver/index.js";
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

const staticDir = join(__dirname, "static");

/**
 * upload_file 的路径边界：工作区 + 本会话插件 tmp。
 *
 * - 工作区：插件 spawn 子进程时不传 cwd，沿用 opencode 进程的工作目录（1.x 的
 *   `getAppDirectory()` 同源）；
 * - 插件 tmp：`--user-data-dir` 是会话数据目录，其下的 `tmp` 即 1.x 的
 *   `getSessionTmpDir(sid)`（未传时回落到 Electron 默认 userData/tmp）。
 */
function resolveUploadRoots(dataDir: string): UploadRoots {
  const workspace = process.cwd();
  return { roots: [workspace, join(dataDir, "tmp")], baseDir: workspace };
}

let win: BrowserWindow | null = null;
let driverRef: Driver | null = null;
let opsRuntime: OpsRuntime | null = null;
let transport: TransportServer | null = null;
let transportStopped = false;
const notifier = createNotifier(logger);

if (args.notifyUrl) notifier.setUrl(args.notifyUrl);

const lifecycle = new Lifecycle({
  app,
  logger,
  title: args.title,
  getWindow: () => win,
  getDriver: () => driverRef,
  getPort: () => transport?.port ?? 0,
  // 插件从不调 /api/close-session；关闭/退出前强制落盘下载历史。
  flushDownloads: () => opsRuntime?.downloads.flush(),
  stopTransport: async () => {
    if (transportStopped) return;
    transportStopped = true;
    await transport?.stop();
  },
});

async function runOverlaySelfTest(): Promise<void> {
  if (!win || win.isDestroyed()) return;
  try {
    const result = await win.webContents.executeJavaScript("window.btHost.selfTest()", true);
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify({ error: String(error) })}\n`);
  }
}

async function attachDriver(dataDir: string): Promise<void> {
  if (!win) return;
  const commandLineDownloadDir = args.downloadDir?.trim() || undefined;
  try {
    const driver = await createElectronDriver(win, logger, {
      defaultDirectory: join(dataDir, "downloads"),
      initialUrl: "about:blank",
    });
    driverRef = driver;
    opsRuntime = createOps(
      {
        driver,
        logger,
        clock: () => Date.now(),
        defaultTimeoutMs: 15_000,
        dataDir,
      },
      { uploadRoots: resolveUploadRoots(dataDir), downloadDir: commandLineDownloadDir },
    );
    logger.info("command runtime ready");
  } catch (error) {
    logger.error("attach driver failed", error);
  }
}

app.whenReady().then(async () => {
  handleUiProtocol(staticDir);
  registerWindowIpc();

  const dataDir = args.userDataDir || app.getPath("userData");
  win = createHostWindow({
    preloadPath: join(__dirname, "preload-panel.cjs"),
    title: args.title,
  });

  if (process.env.BT_P1_OVERLAY_SELFTEST === "1") {
    win.webContents.once("did-finish-load", () => {
      setTimeout(() => void runOverlaySelfTest(), 300);
    });
  }

  await attachDriver(dataDir);

  transport = await startTransport({
    port: args.port,
    token: args.token,
    logger,
    context: {
      status: () => lifecycle.status(),
      close: async () => lifecycle.close(),
      closeSession: async () => {
        const result = opsRuntime?.closeSession() ?? { closed: true };
        return result;
      },
      setNotifyUrl: async (body) => {
        const url = typeof body.url === "string" ? body.url : "";
        return notifier.setUrl(url);
      },
      execute: async (command, body, signal) => {
        if (!opsRuntime) throw new AppError("not_ready", "page command runtime is not ready", 200);
        return opsRuntime.execute(command, body, signal);
      },
    },
  });
  logger.info(`transport listening on 127.0.0.1:${transport.port}`);
}).catch((error) => {
  logger.error("startup failed", error);
  app.quit();
});

app.on("window-all-closed", () => {
  void lifecycle.shutdown();
});

app.on("will-quit", () => {
  try {
    opsRuntime?.downloads.flush();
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
