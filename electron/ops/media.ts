import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import type { FakeAudioConfig, FakeVideoConfig, Json } from "../shared/types.js";

/** 媒体启动配置文件（相对会话数据目录）。 */
export const MEDIA_CONFIG_PATH = join("media", "config.json");
/** 未启用启动开关时的返回文案（与需求卡一致）。 */
export const MEDIA_RESTART_MESSAGE = "已配置，需重启实例生效";

/** 启动时已生效的媒体配置（由 main 从启动参数 + 持久化配置合并后注入）。 */
export interface MediaStartup {
  audio?: FakeAudioConfig;
  video?: FakeVideoConfig;
}

export interface MediaConfigFile {
  audio?: FakeAudioConfig;
  video?: FakeVideoConfig;
}

function numberOr(value: unknown, fallback: number): number {
  const raw = Number(value);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** 校验并归一化模拟麦克风参数（与 1.x kind/必填项同口径）。 */
export function normalizeAudioConfig(args: Record<string, unknown>): FakeAudioConfig {
  const kind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "";
  switch (kind) {
    case "tone":
      return { kind, freq: numberOr(args.freq, 440), durMs: numberOr(args.durMs, 200) };
    case "seq": {
      const notes = Array.isArray(args.notes) ? (args.notes as Json[]) : [];
      return { kind, notes };
    }
    case "dtmf":
      return { kind, digits: typeof args.digits === "string" ? args.digits : "" };
    case "noise":
      return { kind, durMs: numberOr(args.durMs, 400) };
    case "audio": {
      const data = typeof args.data === "string" ? args.data : "";
      if (!data) throw new Error("data (base64 audio) is required for kind=audio");
      return { kind, data, loop: boolOr(args.loop, false) };
    }
    case "ambient":
    case "stop":
      return { kind };
    case "":
      throw new Error("kind is required (tone/seq/dtmf/noise/audio/ambient/stop)");
    default:
      throw new Error(`unknown kind: ${kind} (tone/seq/dtmf/noise/audio/ambient/stop)`);
  }
}

/** 校验并归一化模拟摄像头参数（与 1.x kind/必填项同口径）。 */
export function normalizeVideoConfig(args: Record<string, unknown>): FakeVideoConfig {
  const kind = typeof args.kind === "string" ? args.kind.trim().toLowerCase() : "";
  switch (kind) {
    case "image": {
      const data = typeof args.data === "string" ? args.data : "";
      if (!data) throw new Error("data (base64 image) is required for kind=image");
      return { kind, data };
    }
    case "video": {
      const url = typeof args.url === "string" ? args.url : "";
      if (!url) throw new Error("url is required for kind=video");
      return { kind, url, loop: boolOr(args.loop, true) };
    }
    case "auto":
    case "stop":
      return { kind };
    case "":
      throw new Error("kind is required (image/video/auto/stop)");
    default:
      throw new Error(`unknown kind: ${kind} (image/video/auto/stop)`);
  }
}

/** 归一化到可比较的完整字段签名；缺省值与 normalize 保持同口径。 */
function audioSignature(config: FakeAudioConfig): string {
  switch (config.kind) {
    case "tone":
      return JSON.stringify({
        kind: config.kind,
        freq: numberOr(config.freq, 440),
        durMs: numberOr(config.durMs, 200),
      });
    case "seq":
      return JSON.stringify({ kind: config.kind, notes: config.notes ?? [] });
    case "dtmf":
      return JSON.stringify({ kind: config.kind, digits: config.digits ?? "" });
    case "noise":
      return JSON.stringify({ kind: config.kind, durMs: numberOr(config.durMs, 400) });
    case "audio":
      return JSON.stringify({
        kind: config.kind,
        data: config.data ?? "",
        loop: boolOr(config.loop, false),
      });
    default:
      return JSON.stringify({ kind: config.kind });
  }
}

/** 归一化到可比较的完整字段签名；缺省值与 normalize 保持同口径。 */
function videoSignature(config: FakeVideoConfig): string {
  switch (config.kind) {
    case "image":
      return JSON.stringify({ kind: config.kind, data: config.data ?? "" });
    case "video":
      return JSON.stringify({
        kind: config.kind,
        url: config.url ?? "",
        loop: boolOr(config.loop, true),
      });
    default:
      return JSON.stringify({ kind: config.kind });
  }
}

function sameAudio(left: FakeAudioConfig | undefined, right: FakeAudioConfig): boolean {
  return !!left && audioSignature(left) === audioSignature(right);
}

function sameVideo(left: FakeVideoConfig | undefined, right: FakeVideoConfig): boolean {
  return !!left && videoSignature(left) === videoSignature(right);
}

function isStop(kind: string): boolean {
  return kind === "stop";
}

function configPath(dataDir: string): string {
  return join(dataDir, MEDIA_CONFIG_PATH);
}

function readConfig(dataDir: string): MediaConfigFile {
  const path = configPath(dataDir);
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as MediaConfigFile;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** 原子写媒体配置；无 dataDir（单测）时跳过持久化。 */
function persist(dataDir: string, patch: MediaConfigFile): void {
  if (!dataDir) return;
  const current = readConfig(dataDir);
  const next: MediaConfigFile = { ...current, ...patch };
  const path = configPath(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  renameSync(tmp, path);
}

function activePayload(kind: string): Json {
  return { injected: kind, active: true, requiresRestart: false } as unknown as Json;
}

function restartPayload(kind: string): Json {
  return {
    injected: kind,
    configured: true,
    active: false,
    requiresRestart: true,
    message: MEDIA_RESTART_MESSAGE,
  } as unknown as Json;
}

/**
 * fake_audio：启动开关方案。参数（含 freq/data/url 等全字段）与启动配置一致才
 * 返回 active；否则写持久化并由下次启动生效。`stop` 清除持久化，不再追加假设备开关。
 */
export function fakeAudio(
  args: Record<string, unknown>,
  startup: MediaStartup | undefined,
  dataDir: string | undefined,
): Json {
  const config = normalizeAudioConfig(args);
  const startupAudio = startup?.audio;
  if (isStop(config.kind)) {
    const wasActive = !!startupAudio && !isStop(startupAudio.kind);
    // patch 里显式 undefined 会被 JSON.stringify 丢弃，从而真正移除启动开关。
    persist(dataDir ?? "", { audio: undefined });
    return wasActive ? restartPayload(config.kind) : activePayload(config.kind);
  }
  const alreadyActive = sameAudio(startupAudio, config);
  persist(dataDir ?? "", { audio: config });
  return alreadyActive ? activePayload(config.kind) : restartPayload(config.kind);
}

/** fake_video：与 fake_audio 同口径（启动开关 + 重启生效）。 */
export function fakeVideo(
  args: Record<string, unknown>,
  startup: MediaStartup | undefined,
  dataDir: string | undefined,
): Json {
  const config = normalizeVideoConfig(args);
  const startupVideo = startup?.video;
  if (isStop(config.kind)) {
    const wasActive = !!startupVideo && !isStop(startupVideo.kind);
    persist(dataDir ?? "", { video: undefined });
    return wasActive ? restartPayload(config.kind) : activePayload(config.kind);
  }
  const alreadyActive = sameVideo(startupVideo, config);
  persist(dataDir ?? "", { video: config });
  return alreadyActive ? activePayload(config.kind) : restartPayload(config.kind);
}
