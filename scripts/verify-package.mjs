#!/usr/bin/env node
// 校验 2.0 便携 zip：解压 → 可执行文件 / resources/app.asar / frontend/dist / 体积 / sha256。
//
// 用法：node scripts/verify-package.mjs [--zip <path>] [--dir <解压目录>]
// 依赖：先 npm run build（复用 dist/util/unzip.js 的纯 Node 解压实现）
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 当前平台对应的 zip 产物匹配规则。 */
function platformPattern(platform = process.platform) {
  return platform === "win32" ? /-win-x64\.zip$/ : /-linux-x64\.zip$/;
}

/** 在 release 目录里找最新的平台 zip（也可传 --zip 指定）。 */
export function findArtifact(projectRoot, platform = process.platform) {
  const outputDir = join(projectRoot, "release");
  if (!existsSync(outputDir)) return null;
  const pattern = platformPattern(platform);
  return (
    readdirSync(outputDir)
      .filter((name) => pattern.test(name))
      .map((name) => join(outputDir, name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null
  );
}

/** 递归查找解压根目录下的可执行文件，返回其所在目录（Electron 应用根）。 */
export function locateAppRoot(directory, executableName) {
  const direct = join(directory, executableName);
  if (existsSync(direct)) return { executable: direct, appRoot: directory };
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const found = locateAppRoot(join(directory, entry.name), executableName);
    if (found) return found;
  }
  return null;
}

/** 解压产物到目标目录；返回可执行文件与应用根。 */
export async function extractArtifact(artifact, destDir) {
  const { extractZip } = await import(pathToFileURL(join(root, "dist", "util", "unzip.js")).href);
  const result = await extractZip(artifact, destDir);
  const executableName = process.platform === "win32" ? "bt-shell.exe" : "bt-shell";
  const located = locateAppRoot(destDir, executableName);
  if (!located) throw new Error(`解压后未找到 ${executableName}`);
  return { ...located, ...result };
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function mib(bytes) {
  return Number((bytes / 1024 / 1024).toFixed(2));
}

async function main() {
  const args = process.argv.slice(2);
  const zipArg = args.indexOf("--zip");
  const dirArg = args.indexOf("--dir");
  const artifact = zipArg >= 0 ? resolve(args[zipArg + 1]) : findArtifact(root);
  if (!artifact || !existsSync(artifact)) throw new Error("未找到打包产物；先运行 node scripts/package.mjs");

  const keep = dirArg >= 0;
  const dest = keep ? resolve(args[dirArg + 1]) : mkdtempSync(join(tmpdir(), "bt-verify-"));
  try {
    const extracted = await extractArtifact(artifact, dest);
    const failures = [];
    const appAsar = join(extracted.appRoot, "resources", "app.asar");
    const frontendDist = join(extracted.appRoot, "resources", "frontend", "dist");
    const frontendIndex = join(frontendDist, "index.html");
    if (!existsSync(extracted.executable)) failures.push("可执行文件缺失");
    if (!existsSync(appAsar)) failures.push("resources/app.asar 缺失（asar 未生效）");
    if (!existsSync(frontendIndex)) {
      failures.push("resources/frontend/dist/index.html 缺失");
    } else {
      const html = readFileSync(frontendIndex, "utf8");
      const scriptMatch = html.match(/<script[^>]+src=["']([^"']+)["']/i);
      const scriptRel = scriptMatch ? scriptMatch[1].replace(/^\.?\//, "") : "";
      const bundlePath = scriptRel ? join(frontendDist, scriptRel) : "";
      if (!scriptRel || !bundlePath.startsWith(frontendDist)) {
        failures.push("resources/frontend/dist/index.html 未引用有效的入口脚本");
      } else if (!existsSync(bundlePath) || statSync(bundlePath).size < 1000) {
        failures.push(`resources/frontend/dist/${scriptRel} 缺失或过小`);
      }
    }
    const artifactSize = statSync(artifact).size;
    if (artifactSize < 50 * 1024 * 1024) failures.push(`产物过小（${mib(artifactSize)} MiB）`);
    if (existsSync(appAsar) && statSync(appAsar).size < 100 * 1024) failures.push("app.asar 过小，疑似未打进 main/preload");

    const report = {
      artifact,
      zipSizeMiB: mib(artifactSize),
      zipSha256: sha256File(artifact),
      entries: extracted.entries,
      extractedMiB: mib(extracted.bytes),
      executable: extracted.executable,
      appAsarMiB: existsSync(appAsar) ? mib(statSync(appAsar).size) : 0,
      frontendDist: existsSync(frontendIndex),
      failures,
    };
    console.log(JSON.stringify(report, null, 2));
    if (failures.length > 0) {
      console.error(`[verify-package] ${failures.length} failure(s)`);
      process.exitCode = 1;
    }
  } finally {
    if (!keep) rmSync(dest, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`[verify-package] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
