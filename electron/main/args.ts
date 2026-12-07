import { randomBytes } from "crypto";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { FakeAudioConfig, FakeVideoConfig } from "../shared/types.js";

/** 启动参数：与现有插件 spawn 参数兼容。 */
export interface LaunchArgs {
  port: number;
  token: string;
  title: string;
  userDataDir: string;
  notifyUrl: string | null;
  browsersPath: string | null;
  downloadDir: string | null;
  /** 启动开关形式的模拟麦克风配置（`--fake-audio <json>`）。 */
  fakeAudio: FakeAudioConfig | null;
  /** 启动开关形式的模拟摄像头配置（`--fake-video <json>`）。 */
  fakeVideo: FakeVideoConfig | null;
}

/** 媒体启动配置（`<dataDir>/media/config.json`，由 fake_audio/fake_video 写入）。 */
export interface MediaConfigFile {
  audio?: FakeAudioConfig;
  video?: FakeVideoConfig;
}

/** 媒体启动配置相对路径（与 ops/media.ts 保持一致）。 */
const MEDIA_CONFIG_PATH = join("media", "config.json");

/** 读取 `--flag <json>`；非法 JSON 视为未提供（不阻塞启动）。 */
function readJsonArg<T>(argv: string[], flag: string): T | null {
  const raw = readPair(argv, flag);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

/** 读取持久化的媒体启动配置；不存在/坏 JSON 返回空对象。 */
export function loadMediaConfig(dataDir: string): MediaConfigFile {
  if (!dataDir) return {};
  const path = join(dataDir, MEDIA_CONFIG_PATH);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as MediaConfigFile;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** 合并启动参数与持久化配置（命令行优先）；`stop` 视为未启用。 */
export function resolveMediaStartup(args: LaunchArgs, dataDir: string): MediaConfigFile {
  const persisted = loadMediaConfig(dataDir);
  const audio = args.fakeAudio ?? persisted.audio;
  const video = args.fakeVideo ?? persisted.video;
  return {
    audio: audio && audio.kind !== "stop" ? audio : undefined,
    video: video && video.kind !== "stop" ? video : undefined,
  };
}

function readPair(argv: string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  if (index < 0) return null;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) return null;
  return value;
}

function parsePort(raw: string | null): number {
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0 || value > 65535) return 0;
  return Math.floor(value);
}

function resolveToken(argv: string[], env: NodeJS.ProcessEnv): string {
  const explicit = readPair(argv, "--token") ?? env.BT_SHELL_TOKEN ?? "";
  if (explicit.trim()) return explicit.trim();
  return randomBytes(16).toString("hex");
}

/**
 * 解析 Electron 启动参数。忽略位置参数（开发态 `electron dist/main.cjs` 会带入脚本路径）。
 * @param argv 不包含 node/electron 可执行文件本身
 * @param env 进程环境
 */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): LaunchArgs {
  return {
    port: parsePort(readPair(argv, "--port")),
    token: resolveToken(argv, env),
    title: readPair(argv, "--title")?.trim() || "bt-shell",
    userDataDir: readPair(argv, "--user-data-dir")?.trim() || "",
    notifyUrl: readPair(argv, "--notify-url") ?? env.BT_SHELL_NOTIFY_URL ?? null,
    browsersPath: readPair(argv, "--browsers-path"),
    downloadDir: readPair(argv, "--download-dir"),
    fakeAudio: readJsonArg<FakeAudioConfig>(argv, "--fake-audio"),
    fakeVideo: readJsonArg<FakeVideoConfig>(argv, "--fake-video"),
  };
}
