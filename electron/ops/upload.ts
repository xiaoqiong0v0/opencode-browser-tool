import { existsSync, realpathSync, statSync } from "fs";
import { basename, isAbsolute, resolve } from "path";
import type { Driver, Json } from "../shared/types.js";
import { str } from "./selector.js";

export interface UploadRoots {
  /** 允许上传的目录（工作区 / 插件数据目录 / 下载目录 / 系统临时目录）。 */
  roots: string[];
  /** 相对路径基准目录；为空时相对路径按进程 cwd 解析。 */
  baseDir?: string;
}

/** 路径是否位于目录之内（含目录自身）。 */
function insideDir(target: string, dir: string): boolean {
  const root = resolve(dir);
  const candidate = resolve(target);
  if (candidate === root) return true;
  return candidate.startsWith(root.endsWith("/") || root.endsWith("\\") ? root : `${root}${separatorOf(root)}`);
}

function separatorOf(path: string): string {
  return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

/** 解析真实路径；文件不存在时返回原路径（后续存在性校验会报错）。 */
function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function readbackExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const el = document.querySelector(${literal});
    if (!el) return { error: "element not found" };
    if (!el.files) return { error: "not a file input" };
    const names = [];
    for (let i = 0; i < el.files.length; i++) names.push(el.files[i].name);
    return { count: el.files.length, names };
  })()`;
}

/**
 * upload_file：路径校验（存在 + 允许根目录）→ 挂载 → 回读 `el.files` 校验。
 *
 * 与 1.x 对齐：文件不存在直接报错；挂载后文件名必须真的出现，不报假成功。
 * 允许根目录由 Transport/主进程注入（工作区、插件数据目录、下载目录、系统临时目录）。
 */
export async function uploadFile(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
  roots?: UploadRoots,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const rawPath = str(args.filePath);
  if (!rawPath) throw new Error("filePath is required");
  const absolute = isAbsolute(rawPath)
    ? rawPath
    : roots?.baseDir
      ? resolve(roots.baseDir, rawPath)
      : resolve(rawPath);
  if (!existsSync(absolute) || !statSync(absolute).isFile()) {
    throw new Error(`file not found: ${rawPath}`);
  }
  const real = realOrSelf(absolute);
  // 传入 UploadRoots 即启用边界校验（空 roots 视为全部拒绝）；单测不传时才跳过。
  if (roots) {
    const allowed = roots.roots.some((root) => insideDir(real, realOrSelf(root)));
    if (!allowed) throw new Error(`file is outside the allowed directories: ${rawPath}`);
  }
  await driver.target().files.setInputFiles({
    selector,
    files: [real],
    timeoutMs,
    signal,
  });
  const expected = basename(absolute);
  const value = await driver.target().evaluate(readbackExpression(selector), { timeoutMs, signal });
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.error === "string") throw new Error(record.error);
    const count = typeof record.count === "number" ? record.count : 0;
    const names = Array.isArray(record.names) ? record.names.filter((n): n is string => typeof n === "string") : [];
    if (count < 1 || !names.includes(expected)) {
      throw new Error(
        `upload verification failed: files.length=${count}, names=${JSON.stringify(names)}, expected=${expected}`,
      );
    }
  }
  return { uploaded: true };
}
