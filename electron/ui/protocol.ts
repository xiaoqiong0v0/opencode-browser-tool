import { net, protocol } from "electron";
import { extname, join } from "path";
import { pathToFileURL } from "url";

/** 宿主 UI 文档映射：bt-ui://app → panel.html；bt-ui://overlay → overlay.html。 */
const DOCUMENTS: Record<string, string> = {
  app: "panel.html",
  overlay: "overlay.html",
};

/** 宿主 UI 的静态脚本资源（bt-ui://app/panel-ui.js）。 */
const ASSETS: Record<string, string> = {
  "app/panel-ui.js": "panel-ui.js",
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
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

/**
 * app ready 之后注册协议处理器；只允许固定文档名，不做路径拼接。
 * UI 层不直接读文件系统：统一走 net.fetch(file://...) 由 Electron 读取。
 */
export function handleUiProtocol(staticDir: string): void {
  protocol.handle("bt-ui", async (request) => {
    const url = new URL(request.url);
    // 先按「host + path」查资源，再回落到文档名（脚本请求的 host 也是 app）。
    const asset = ASSETS[`${url.hostname}${url.pathname}`];
    const name = asset ?? DOCUMENTS[url.hostname];
    if (!name) return new Response("not found", { status: 404 });
    try {
      const response = await net.fetch(pathToFileURL(join(staticDir, name)).toString());
      if (!response.ok) return new Response("not found", { status: 404 });
      return new Response(response.body, {
        status: 200,
        headers: { "Content-Type": MIME[extname(name)] ?? "application/octet-stream" },
      });
    } catch {
      return new Response("not found", { status: 404 });
    }
  });
}
