import { net, protocol } from "electron";
import { extname, join } from "path";
import { pathToFileURL } from "url";

/**
 * 宿主壳文档映射：bt-ui://app（含 / ）→ electron/ui/static/panel.html。
 *
 * 真正的 UI（工具栏/面板/覆盖层）由 frontend/dist 构建产物提供，宿主壳通过
 * `bt-ui://app/<name>` 加载固定的前端 bundle 与页面；这里做白名单映射，
 * 不拼接任意路径（无路径穿越面）。
 */
const SHELL_DOCUMENTS: Record<string, string> = {
  "": "panel.html",
  "/": "panel.html",
  "/panel.html": "panel.html",
};

/** 允许从 frontend/dist 提供的固定文件名（与 frontend/scripts/build.mjs 产物一致）。 */
const FRONTEND_FILES: ReadonlySet<string> = new Set([
  "index.html",
  "index.js",
  "toolbar.html",
  "toolbar.js",
  "overlay.html",
  "overlay.js",
  "newtab.html",
  "newtab.js",
]);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/** 必须在 app ready 之前调用。 */
export function registerUiScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "bt-ui",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

/** UI 层不直接读文件系统：统一走 net.fetch(file://...) 由 Electron 读取（兼容 asar/extraResources）。 */
async function serveFile(path: string): Promise<Response> {
  try {
    const response = await net.fetch(pathToFileURL(path).toString());
    if (!response.ok) return new Response("not found", { status: 404 });
    return new Response(response.body, {
      status: 200,
      headers: { "Content-Type": MIME[extname(path)] ?? "application/octet-stream" },
    });
  } catch {
    return new Response("not found", { status: 404 });
  }
}

/**
 * app ready 之后注册协议处理器。
 *
 * @param staticDir  宿主壳目录（electron/dist/static）
 * @param frontendDir frontend/dist 目录（dev 为仓库内路径，打包后为 resources/frontend/dist）
 */
export function handleUiProtocol(staticDir: string, frontendDir: string): void {
  protocol.handle("bt-ui", async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== "app") return new Response("not found", { status: 404 });
    const pathname = url.pathname || "/";
    const shell = SHELL_DOCUMENTS[pathname];
    if (shell) return serveFile(join(staticDir, shell));
    const name = pathname.replace(/^\//, "");
    if (FRONTEND_FILES.has(name)) return serveFile(join(frontendDir, name));
    return new Response("not found", { status: 404 });
  });
}
