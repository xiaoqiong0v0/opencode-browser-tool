import { createServer, type IncomingMessage, type Server, type ServerResponse } from "http";
import { AppError, toAppError } from "../shared/errors.js";
import type { LoggerLike } from "../shared/types.js";
import { authorize, corsHeaders } from "./auth.js";
import { route, type RouterContext } from "./router.js";

export interface TransportServerOptions {
  port: number;
  token: string;
  context: RouterContext;
  logger: LoggerLike;
  maxBodyBytes?: number;
}

export interface TransportServer {
  readonly port: number;
  readonly url: string;
  stop(): Promise<void>;
}

/**
 * 请求体上限：整屏 PNG 的 base64 可能远超 1MB（2K 视口常见 2–6MB），
 * 覆盖层 `shot-save`/`shot-select` 回传裁剪图时会撞上限，故放宽到 32MB。
 */
const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;

interface Envelope {
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: Envelope,
  origin: string | null,
  afterReply?: () => void,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...corsHeaders(origin),
  });
  if (afterReply) res.once("finish", afterReply);
  res.end(body);
}

function sendEmpty(res: ServerResponse, status: number, origin: string | null): void {
  res.writeHead(status, corsHeaders(origin));
  res.end();
}

/** 读取 JSON body；有硬上限，超限返回 413。 */
function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new AppError("payload_too_large", "request body too large", 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new AppError("bad_request", "request body is not valid JSON", 400));
      }
    });
    req.on("error", reject);
  });
}

function httpStatusFor(error: AppError): number {
  if (error.status === 401 || error.status === 403 || error.status === 404) return error.status;
  if (error.status === 413 || error.status === 400) return error.status;
  // 已知路由的业务失败保持 HTTP 200，由包络 success:false 表达（与旧客户端兼容）。
  return 200;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: TransportServerOptions,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const pathname = url.pathname;
  // 客户端在响应写完前断开时取消在途命令；与 Driver 的取消信号同一条链。
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  const auth = authorize(pathname, req.method, req.headers, options.token);
  if (!auth.ok) {
    sendJson(res, auth.status, { success: false, error: auth.error, code: auth.code }, auth.origin);
    return;
  }
  if (auth.preflight) {
    sendEmpty(res, 204, auth.origin);
    return;
  }
  if ((req.method ?? "").toUpperCase() !== "POST") {
    sendJson(res, 405, { success: false, error: "method not allowed", code: "method_not_allowed" }, auth.origin);
    return;
  }
  let body: unknown;
  try {
    body = await readBody(req, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  } catch (error) {
    const appError = toAppError(error, "bad_request");
    sendJson(res, httpStatusFor(appError), { success: false, error: appError.message, code: appError.code }, auth.origin);
    return;
  }
  try {
    const result = await route(options.context, pathname, body, controller.signal);
    if (res.destroyed || res.writableEnded) return;
    sendJson(res, 200, { success: true, data: result.data }, auth.origin, result.afterReply);
  } catch (error) {
    // 客户端已断开时不再写响应（写入会抛错或静默失败）。
    if (res.destroyed || res.writableEnded) return;
    const appError = toAppError(error);
    sendJson(res, httpStatusFor(appError), { success: false, error: appError.message, code: appError.code }, auth.origin);
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    });
  });
}

/** 启动只绑回环的 HTTP Transport。 */
export async function startTransport(options: TransportServerOptions): Promise<TransportServer> {
  const server = createServer((req, res) => {
    void handleRequest(req, res, options).catch((error) => {
      options.logger.error("transport request failed", error);
      if (!res.headersSent) {
        sendJson(res, 500, { success: false, error: "internal error", code: "internal_error" }, null);
      }
    });
  });
  const port = await listen(server, options.port);
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
