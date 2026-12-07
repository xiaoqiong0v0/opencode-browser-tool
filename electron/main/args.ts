import { randomBytes } from "crypto";

/** P1 启动参数：与现有插件 spawn 参数兼容，下载/注入本期只解析不使用。 */
export interface LaunchArgs {
  port: number;
  token: string;
  title: string;
  userDataDir: string;
  notifyUrl: string | null;
  browsersPath: string | null;
  downloadDir: string | null;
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
  };
}
