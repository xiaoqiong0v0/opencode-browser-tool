import { app, Menu, nativeTheme, type BrowserWindow } from "electron";
import { existsSync, mkdirSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { AppError, BROWSER_CLOSED_MESSAGE } from "./shared/errors.js";
import { PANEL_CHANGED_CHANNEL, type PanelChangedPayload } from "./shared/ipc.js";
import { createLogger } from "./shared/logger.js";
import { recordsSignature } from "./shared/records-signature.js";
import { themeBackground } from "./shared/theme.js";
import type { Driver } from "./shared/types.js";
import { parseArgs, resolveMediaStartup, type MediaConfigFile } from "./main/args.js";
import { registerWindowIpc } from "./main/ipc.js";
import { Lifecycle } from "./main/lifecycle.js";
import { ThemeController } from "./main/theme.js";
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
    // 兼容历史布局的排查文件；只落盘，不打印内容。
    writeFileSync(join(args.userDataDir, "bt-auth-token"), args.token, "utf8");
  } catch (error) {
    logger.warn("prepare user data dir failed", error);
  }
}

const dataDir = args.userDataDir || app.getPath("userData");

/**
 * 定位 frontend/dist：打包后在 resources/frontend/dist（extraResources），
 * dev 模式在仓库根 frontend/dist（直接跑 electron/dist/main.cjs）。
 */
function resolveUiAssetsDir(): string {
  const candidates = [
    join(process.resourcesPath, "frontend", "dist"),
    join(__dirname, "..", "..", "frontend", "dist"),
  ];
  return candidates.find((dir) => existsSync(dir)) ?? candidates[1];
}

const uiAssetsDir = resolveUiAssetsDir();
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
 * 关掉「窗口被遮挡/失焦即视为后台页」的默认行为。
 *
 * 自动化场景下窗口常被终端等其它窗口盖住：一旦 Chromium 判定页面隐藏（Windows 原生
 * 遮挡检测），CDP 注入的按下/抬起/按键会被静默丢弃（只剩 mousemove），表现为点击
 * 「返回成功但页面没反应」。这里让被遮挡的窗口仍按前台页调度。
 */
function applyAutomationSwitches(): void {
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
}

applyAutomationSwitches();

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
let themeController: ThemeController | null = null;
let transport: TransportServer | null = null;
let transportStopped = false;
/** 上次推送的面板状态签名（面板开关 + 记录集），无变化不重复推。 */
let lastPanelSignature = "";
const notifier = createNotifier(logger);

if (args.notifyUrl) notifier.setUrl(args.notifyUrl);

/** 视图 API 共用入口：窗口关闭/未就绪时返回可读错误，不访问半成品 runtime。 */
function currentOps(): OpsRuntime {
  if (windowClosed || !runtime) {
    throw new AppError("browser_closed", BROWSER_CLOSED_MESSAGE, 200);
  }
  return runtime.ops;
}

/** 发送类结果统一触发插件最小通知（count/sent 字段）；失败只在 notifier 内记日志。 */
function notifyWhenSent(result: unknown): void {
  const raw = result as { count?: unknown; sent?: unknown } | null;
  const count = Number(raw?.sent ?? raw?.count ?? 0);
  if (Number.isInteger(count) && count > 0) void notifier.notify(count);
}

/**
 * 视图状态变化后推一次事件给宿主页（替代 500ms 常驻轮询）。
 *
 * 只在状态已写完、锁（同步块）之外调用；载荷只带 `panel_open`，记录/模式由宿主页
 * 收到事件后按需再拉一次。
 *
 * 覆盖层 move 事件 80ms 一次，若无条件推送，宿主页会反复拉带整屏 base64 的全量
 * 面板状态。这里先比「面板开关 + 记录集签名」，无变化直接不推。
 */
function pushPanelChanged(): void {
  const win = runtime?.win;
  if (!win || win.isDestroyed()) return;
  const modes = runtime ? runtime.ops.annotate.state() : { annotate: false, shot: false, panel_open: false };
  const records = runtime ? runtime.ops.records.unsent({ includeImages: true }) : [];
  const signature = `${modes.panel_open}|${modes.annotate}|${modes.shot}|${recordsSignature(records)}`;
  if (signature === lastPanelSignature) return;
  lastPanelSignature = signature;
  win.webContents.send(PANEL_CHANGED_CHANNEL, {
    panel_open: modes.panel_open,
  } satisfies PanelChangedPayload);
}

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

/** 自检等待宿主页 React 异步挂载的上限与轮询间隔（ms）。 */
const SELFTEST_ELEMENT_TIMEOUT_MS = 5000;
const SELFTEST_ELEMENT_POLL_MS = 50;

/**
 * 轮询等待宿主页元素挂载（React 异步渲染，did-finish-load 后固定延时不可靠）。
 * 超时抛出带缺失选择器的明确错误。
 */
async function waitForHostElements(win: BrowserWindow, selectors: string[]): Promise<void> {
  const script = `(async () => {
    const selectors = ${JSON.stringify(selectors)};
    const deadline = Date.now() + ${SELFTEST_ELEMENT_TIMEOUT_MS};
    for (;;) {
      const missing = selectors.filter((selector) => !document.querySelector(selector));
      if (missing.length === 0) return { ok: true, missing: [] };
      if (Date.now() >= deadline) return { ok: false, missing };
      await new Promise((resolve) => setTimeout(resolve, ${SELFTEST_ELEMENT_POLL_MS}));
    }
  })()`;
  const result = (await win.webContents.executeJavaScript(script, true)) as
    | { ok?: boolean; missing?: string[] }
    | null;
  if (!result?.ok) {
    const missing = Array.isArray(result?.missing) ? result.missing.join(", ") : selectors.join(", ");
    throw new Error(`self-test timed out after ${SELFTEST_ELEMENT_TIMEOUT_MS}ms waiting for: ${missing}`);
  }
}

/**
 * 打包/asar 自检（`BT_UI_SELFTEST=1`）：在宿主页验证 bt-ui 协议能读到 asar 内的
 * HTML 与脚本（net.fetch(file://app.asar/...）），以及 preload 桥已注入。
 * Vite 产物入口脚本为 assets/index-<hash>.js，这里从 index.html 解析实际 src 再取。
 */
async function runUiSelfTestIn(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed()) return;
  try {
    await waitForHostElements(win, ["#records", "#btn-annotate", "#guest"]);
    const result = await win.webContents.executeJavaScript(
      `(async () => {
        const html = await fetch("bt-ui://app");
        const htmlText = await html.text();
        const match = htmlText.match(/<script[^>]+src=["']([^"']+)["']/i);
        const scriptUrl = match ? new URL(match[1], "bt-ui://app/").toString() : "bt-ui://app/assets/missing.js";
        const script = await fetch(scriptUrl);
        const text = await script.text();
        return {
          panel: !!document.getElementById("records"),
          toolbar: !!document.getElementById("btn-annotate"),
          bridge: !!window.bt,
          htmlStatus: html.status,
          scriptStatus: script.status,
          scriptBytes: text.length,
        };
      })()`,
      true,
    );
    const payload = typeof result === "object" && result ? result : { value: result };
    // 落盘同时留痕：Windows GUI 进程的 stdout 未必被父进程管道捕获，E2E 以文件为准。
    writeFileSync(join(dataDir, "ui-selftest.json"), JSON.stringify(payload, null, 2), "utf8");
    process.stdout.write(`[ui-selftest] ${JSON.stringify(payload)}\n`);
  } catch (error) {
    const payload = { error: String(error) };
    try {
      writeFileSync(join(dataDir, "ui-selftest.json"), JSON.stringify(payload, null, 2), "utf8");
    } catch {}
    process.stdout.write(`[ui-selftest] ${JSON.stringify(payload)}\n`);
  }
}

async function runOverlaySelfTest(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed()) return;
  try {
    await waitForHostElements(win, ["#guest", "#bt-overlay"]);
    const result = await win.webContents.executeJavaScript("window.btHost.selfTest()", true);
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stdout.write(`[p1-overlay-selftest] ${JSON.stringify({ error: String(error) })}\n`);
  }
}

/** 创建窗口 + Driver + Ops；失败向上抛（启动失败应显式暴露，并清掉半成品窗口）。 */
async function createRuntime(): Promise<WindowRuntime> {
  const theme = themeController;
  if (!theme) throw new Error("theme controller is not initialized");
  const win = createHostWindow({
    preloadPath: join(__dirname, "preload-panel.cjs"),
    title: args.title,
    backgroundColor: themeBackground(theme.current()),
  });
  try {
    if (process.env.BT_P1_OVERLAY_SELFTEST === "1") {
      win.webContents.once("did-finish-load", () => {
        void runOverlaySelfTest(win);
      });
    }
    if (process.env.BT_UI_SELFTEST === "1") {
      win.webContents.once("did-finish-load", () => {
        void runUiSelfTestIn(win);
      });
    }
    const driver = await createElectronDriver(win, logger, {
      defaultDirectory: join(dataDir, "downloads"),
      initialUrl: "about:blank",
      theme,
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
  // 去掉 Electron 默认菜单栏（File/Edit/View/Window）。
  Menu.setApplicationMenu(null);
  themeController = new ThemeController(nativeTheme);
  themeController.subscribe((theme) => {
    const win = runtime?.win;
    if (win && !win.isDestroyed()) win.setBackgroundColor(themeBackground(theme));
  });
  handleUiProtocol(uiAssetsDir);
  registerWindowIpc({
    getApiConfig: () => ({ port: transport?.port ?? 0, token: args.token }),
    // 「打开文件夹」只允许下载目录与历史分组目录（面板传入的路径来自 /api/downloads 快照）。
    getDownloadRoots: () => runtime?.ops.downloads.roots() ?? [],
    onThemeChange: (mode) => {
      themeController?.setMode(mode);
    },
  });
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
      annotateToggle: async () => {
        const ops = currentOps();
        const annotate = ops.annotate.toggleAnnotate();
        pushPanelChanged();
        return { annotate };
      },
      annotateState: async () => currentOps().annotate.state(),
      annotateRecords: async (body) => {
        const includeImages = body.includeImages === true;
        return currentOps().records.list({ includeImages });
      },
      annotateNote: async (body) => {
        const index = Number(body.index);
        if (!Number.isInteger(index)) throw new AppError("bad_request", "index must be an integer", 200);
        if (typeof body.note !== "string") throw new AppError("bad_request", "note must be a string", 200);
        currentOps().records.setNote(index, body.note);
        pushPanelChanged();
        return { updated: true };
      },
      annotateDelete: async (body) => {
        const index = Number(body.index);
        if (!Number.isInteger(index)) throw new AppError("bad_request", "index must be an integer", 200);
        const records = currentOps().records.remove(index);
        pushPanelChanged();
        return { records };
      },
      annotateClear: async () => {
        const count = currentOps().records.clear();
        pushPanelChanged();
        return { count };
      },
      annotateSend: async () => {
        const result = currentOps().records.send();
        pushPanelChanged();
        if (result.count > 0) void notifier.notify(result.count);
        return { count: result.count };
      },
      annotateConsumeSent: async () => ({ records: currentOps().records.consumeSent() }),
      panelState: async () => {
        const ops = currentOps();
        const modes = ops.annotate.state();
        return {
          records: ops.records.unsent({ includeImages: true }),
          modes: { annotate: modes.annotate, shot: modes.shot },
          panel_open: modes.panel_open,
        };
      },
      panelCmd: async (body) => {
        const cmd = typeof body.cmd === "string" ? body.cmd : "";
        if (!cmd) throw new AppError("bad_request", "cmd is required", 200);
        const ops = currentOps();
        const result = await ops.annotate.command(cmd);
        pushPanelChanged();
        notifyWhenSent(result);
        return result;
      },
      overlayMode: async (body) => {
        const mode = body.mode;
        if (mode !== "none" && mode !== "annotate" && mode !== "shot") {
          throw new AppError("bad_request", "mode must be none/annotate/shot", 200);
        }
        const state = currentOps().annotate.setMode(mode);
        pushPanelChanged();
        return state;
      },
      overlayState: async () => currentOps().annotate.state(),
      overlayNotify: async (body) => {
        const result = await currentOps().annotate.notify(body);
        // 记录新增/改备注/截图保存都会改面板列表，统一推一次（锁外）。
        pushPanelChanged();
        notifyWhenSent(result);
        return result;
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
