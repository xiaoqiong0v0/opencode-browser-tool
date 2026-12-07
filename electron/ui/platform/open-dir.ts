import { shell } from "electron";
import { isAbsolute, relative, resolve } from "path";

export interface OpenDirResult {
  opened: true;
  path: string;
}

export interface OpenDirOptions {
  /** 允许打开的根目录集合（下载目录及其历史分组目录）。 */
  allowedRoots: string[];
}

/** `target` 是否位于某个允许的根目录之内（含根本身）。 */
function withinRoots(target: string, roots: string[]): boolean {
  const resolvedTarget = resolve(target);
  return roots.some((root) => {
    if (!root.trim()) return false;
    const resolvedRoot = resolve(root);
    const rel = relative(resolvedRoot, resolvedTarget);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

/**
 * 用系统文件管理器打开一个下载目录。
 *
 * 只允许下载目录及其历史分组目录：面板传入的路径来自服务端快照，但 IPC 边界
 * 仍做包含性校验，避免被借道打开任意系统目录。
 *
 * @param target 绝对目录路径
 * @param options 允许的根目录（为空时一律拒绝，不做「允许整个磁盘」的兜底）
 * @returns 成功时返回实际打开路径
 * @throws 路径为空/非绝对/不在允许根目录内，或系统打开失败
 */
export async function openDirectory(target: string, options: OpenDirOptions): Promise<OpenDirResult> {
  const path = typeof target === "string" ? target.trim() : "";
  if (!path) throw new Error("download directory path is required");
  if (!isAbsolute(path)) throw new Error(`download directory must be an absolute path: ${path}`);
  if (!withinRoots(path, options.allowedRoots)) {
    throw new Error(`refusing to open a directory outside the download roots: ${path}`);
  }
  const error = await shell.openPath(path);
  if (error) throw new Error(`failed to open directory: ${error}`);
  return { opened: true, path };
}
