#!/usr/bin/env node
// 2.0 Electron 一键打包：electron 构建 → frontend 构建 → electron-builder zip。
//
// 用法：node scripts/package.mjs（Linux 由 CI / WSL 执行同一脚本，自动选 --linux）
// 产物：release/bt-shell-<version>-<win|linux>-x64.zip
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

/** 跑一个子进程，失败即退出（保留原始输出）。 */
function run(label, command, args, cwd = root) {
  console.log(`\n[package] ${label}: ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} exited with code ${result.status}`);
}

function ensureFrontendDeps() {
  if (!existsSync(join(root, "frontend", "node_modules", "vite", "bin", "vite.js"))) {
    throw new Error("frontend 依赖未安装：先执行 npm run build:frontend（或 npm --prefix frontend install）");
  }
}

function ensurePluginBuild() {
  // verify/e2e 复用 dist/util/unzip.js；打包阶段只做存在性检查，缺失时补一次 tsc。
  if (!existsSync(join(root, "dist", "util", "unzip.js"))) {
    run("build plugin dist", process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc")]);
  }
}

function artifactPattern() {
  return process.platform === "win32" ? /-win-x64\.zip$/ : /-linux-x64\.zip$/;
}

function findArtifact() {
  const outputDir = join(root, "release");
  if (!existsSync(outputDir)) return null;
  const candidates = readdirSync(outputDir)
    .filter((name) => artifactPattern().test(name))
    .map((name) => join(outputDir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return candidates[0] ?? null;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

try {
  run("electron build", process.execPath, [join(root, "electron", "build.mjs")]);
  ensureFrontendDeps();
  run(
    "frontend build",
    process.execPath,
    [join(root, "frontend", "node_modules", "vite", "bin", "vite.js"), "build"],
    join(root, "frontend"),
  );
  ensurePluginBuild();
  run(
    "electron-builder",
    process.execPath,
    [join(root, "node_modules", "electron-builder", "cli.js"), process.platform === "win32" ? "--win" : "--linux", "zip"],
  );
  const artifact = findArtifact();
  if (!artifact) throw new Error("打包完成但未找到 zip 产物");
  const size = statSync(artifact).size;
  console.log(
    `\n[package] artifact: ${artifact}\n[package] size: ${(size / 1024 / 1024).toFixed(2)} MiB\n[package] sha256: ${sha256(artifact)}`,
  );
  console.log("[package] 下一步：node scripts/verify-package.mjs");
} catch (error) {
  console.error(`\n[package] failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
