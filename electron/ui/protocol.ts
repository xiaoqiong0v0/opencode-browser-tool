import { net, protocol } from "electron";
import { pathToFileURL } from "url";
import { resolveUiAsset } from "./ui-asset-path.js";

/** 路径解析/白名单/containment 校验见 ui-asset-path.ts；此文件只负责协议注册与读文件。 */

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
async function serveFile(path: string, mime: string): Promise<Response> {
  try {
    const response = await net.fetch(pathToFileURL(path).toString());
    if (!response.ok) return new Response("not found", { status: 404 });
    return new Response(response.body, {
      status: 200,
      headers: { "Content-Type": mime },
    });
  } catch {
    return new Response("not found", { status: 404 });
  }
}

/**
 * app ready 之后注册协议处理器。
 *
 * @param frontendDir frontend/dist 目录（dev 为仓库内路径，打包后为 resources/frontend/dist）
 */
export function handleUiProtocol(frontendDir: string): void {
  protocol.handle("bt-ui", async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== "app") return new Response("not found", { status: 404 });
    const asset = resolveUiAsset(frontendDir, url.pathname || "/");
    if (!asset) return new Response("not found", { status: 404 });
    return serveFile(asset.path, asset.mime);
  });
}
