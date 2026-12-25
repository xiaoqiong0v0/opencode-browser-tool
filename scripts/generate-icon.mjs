#!/usr/bin/env node
/**
 * 由 build/icon.svg 生成应用图标位图与多尺寸 ICO（不引入新依赖，复用 Electron 离屏渲染）。
 *
 * 用法：node scripts/generate-icon.mjs
 * 产物：build/icon.png(1024) / build/icon-512.png / build/icon-256.png / build/icon.ico(16..256)
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const buildDir = join(root, "build");
const svgPath = join(buildDir, "icon.svg");
const ICO_SIZES = [16, 32, 48, 64, 128, 256];

/** 生成单个 PNG 尺寸对应的 ICO 目录项（宽高为 256 时写 0）。 */
function icoEntry(size, offset, length) {
  const entry = Buffer.alloc(16);
  entry.writeUInt8(size >= 256 ? 0 : size, 0);
  entry.writeUInt8(size >= 256 ? 0 : size, 1);
  entry.writeUInt8(0, 2);
  entry.writeUInt8(0, 3);
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(length, 8);
  entry.writeUInt32LE(offset, 12);
  return entry;
}

/** 组装 ICO：ICONDIR + n×ICONDIRENTRY + 各尺寸 PNG 数据（Vista+ PNG 压缩格式）。 */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length + images.length * 16;
  const entries = [];
  const payloads = [];
  for (const { size, data } of images) {
    entries.push(icoEntry(size, offset, data.length));
    payloads.push(data);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...payloads]);
}

/** 在 Electron 主进程中执行：离屏渲染 SVG → PNG / ICO。 */
async function renderInElectron() {
  const { app, BrowserWindow, nativeImage } = await import("electron");
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  await app.whenReady();

  const svg = readFileSync(svgPath, "utf8");
  const html =
    '<!doctype html><html><head><meta charset="utf-8"><style>' +
    "html,body{margin:0;padding:0;background:transparent;overflow:hidden}" +
    "svg{display:block;width:1024px;height:1024px}</style></head><body>" +
    svg +
    "</body></html>";
  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    webPreferences: {
      offscreen: true,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const captured = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });
  const base = captured.resize({ width: 1024, height: 1024, quality: "best" });
  const corner = base.toBitmap();
  // 校验透明通道：左上角(圆角外)应完全透明。
  const cornerAlpha = corner.length >= 4 ? corner[3] : 255;

  mkdirSync(buildDir, { recursive: true });
  const png = (size) => base.resize({ width: size, height: size, quality: "best" }).toPNG();
  writeFileSync(join(buildDir, "icon.png"), png(1024));
  writeFileSync(join(buildDir, "icon-512.png"), png(512));
  writeFileSync(join(buildDir, "icon-256.png"), png(256));
  const icoImages = ICO_SIZES.map((size) => ({ size, data: png(size) }));
  writeFileSync(join(buildDir, "icon.ico"), buildIco(icoImages));

  console.log(
    `[icon] rendered 1024 (${base.getSize().width}x${base.getSize().height}, cornerAlpha=${cornerAlpha}) ` +
      `+ 512/256 + ico[${ICO_SIZES.join(",")}] -> ${buildDir}`,
  );
  win.destroy();
  app.quit();
}

if (!process.versions.electron) {
  if (!existsSync(svgPath)) throw new Error(`missing icon source: ${svgPath}`);
  const electronPath = require("electron");
  if (typeof electronPath !== "string") throw new Error("electron binary path is unavailable");
  const result = spawnSync(electronPath, [fileURLToPath(import.meta.url), "--render"], {
    cwd: root,
    stdio: "inherit",
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
} else {
  renderInElectron().catch((error) => {
    console.error("[icon] render failed:", error);
    process.exit(1);
  });
}
