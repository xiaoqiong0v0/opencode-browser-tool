import { app, type BrowserWindow, type WebContents } from "electron";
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
function resolveUploadRoots(): UploadRoots {
  const workspace = process.cwd();
  const userDataDir = args.userDataDir || app.getPath("userData");
  return { roots: [workspace, join(userDataDir, "tmp")], baseDir: workspace };
}

let win: BrowserWindow | null = null;
let guestRef: WebContents | null = null;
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
  getGuest: () => guestRef,
  getDriver: () => driverRef,
  getPort: () => transport?.port ?? 0,
  stopTransport: async () => {
    if (transportStopped) return;
    transportStopped = true;
    await transport?.stop();
  },
});

async function attachGuest(guest: WebContents): Promise<void> {
  guestRef = guest;
  if (opsRuntime || driverRef) {
    await driverRef?.close().catch(() => {});
    driverRef = null;
    opsRuntime = null;
  }
  try {
    const driver = await createElectronDriver(guest, logger);
    driverRef = driver;
    opsRuntime = createOps(
      {
        driver,
        logger,
        clock: () => Date.now(),
        defaultTimeoutMs: 15_000,
      },
      { uploadRoots: resolveUploadRoots() },
    );
    logger.info("command runtime ready");
  } catch (error) {
    logger.error("attach guest page failed", error);
  }
  // 只有当前 guest 被销毁/渲染进程崩溃时才清理；旧 guest 的迟到事件不得关掉新实例。
  const cleanupGuest = (reason: string): void => {
    if (guestRef !== guest) return;
    guestRef = null;
    logger.warn(`guest ${reason}; clearing page runtime`);
    void driverRef?.close().catch(() => {});
    driverRef = null;
    opsRuntime = null;
  };
  guest.once("destroyed", () => cleanupGuest("destroyed"));
  guest.once("render-process-gone", () => cleanupGuest("render process gone"));
}

async function runOverlaySelfTest(): Promise<void> {
  if (!win || win.isDestroyed()) return;
  try {
    const result = await win.webContents.executeJavaScript("window.btHost.selfTest()", true);
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify({ error: String(error) })}\n`);
  }
}

app.whenReady().then(async () => {
  handleUiProtocol(staticDir);
  registerWindowIpc();

  win = createHostWindow({
    preloadPath: join(__dirname, "preload-panel.cjs"),
    title: args.title,
    onGuest: (guest) => {
      void attachGuest(guest);
    },
  });

  if (process.env.BT_P1_OVERLAY_SELFTEST === "1") {
    win.webContents.once("did-finish-load", () => {
      setTimeout(() => void runOverlaySelfTest(), 300);
    });
  }

  transport = await startTransport({
    port: args.port,
    token: args.token,
    logger,
    context: {
      status: () => lifecycle.status(),
      close: async () => lifecycle.close(),
      closeSession: async () => {
        opsRuntime?.consoleStore.clear();
        return { closed: true };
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
