import { extname, resolve, sep } from "path";

/**
 * bt-ui://app 资源解析（纯路径函数，不依赖 Electron / 文件系统读）。
 *
 * 规则：
 * - `/`、`/index.html` → frontend/dist/index.html
 * - `/assets/<path>` → 仅允许扩展名白名单，且解析后必须仍在 frontend/dist 内
 * - 拒绝 `..`、反斜杠、空字节、白名单外扩展名与越界路径
 */
const INDEX_FILE = "index.html";
const ASSETS_PREFIX = "/assets/";

/** 允许从 frontend/dist 提供的静态资源扩展名 → MIME。 */
export const ASSET_MIME: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

const HTML_MIME = "text/html; charset=utf-8";

export interface UiAsset {
  /** 文件绝对路径（位于 frontend/dist 内） */
  path: string;
  /** 响应 Content-Type */
  mime: string;
}

/**
 * 把 bt-ui://app 的 pathname 解析为 frontend/dist 下的安全文件路径。
 *
 * @param frontendDir frontend/dist 目录
 * @param pathname    URL pathname（含前导 /）
 * @returns 可提供的资源；不在白名单/越界时返回 null
 */
export function resolveUiAsset(frontendDir: string, pathname: string): UiAsset | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname || "/");
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  if (decoded === "/" || decoded === "" || decoded === "/index.html") {
    return { path: resolve(frontendDir, INDEX_FILE), mime: HTML_MIME };
  }
  if (!decoded.startsWith(ASSETS_PREFIX)) return null;
  const relativePath = decoded.slice(1);
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  const mime = ASSET_MIME[extname(decoded).toLowerCase()];
  if (!mime) return null;
  const root = resolve(frontendDir);
  const target = resolve(root, relativePath);
  const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`;
  if (!target.startsWith(rootPrefix)) return null;
  return { path: target, mime };
}
