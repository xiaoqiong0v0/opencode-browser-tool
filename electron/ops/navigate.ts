import type { Driver, Json } from "../shared/types.js";

interface DocumentState {
  url: string;
  timeOrigin: number;
  readyState: string;
}

function normalizeUrl(raw: string): string {
  const url = raw.trim();
  if (!url) throw new Error("url is required");
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (url.startsWith("//")) return `https:${url}`;
  return `http://${url}`;
}

async function readDocumentState(
  driver: Driver,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DocumentState> {
  const value = await driver.target().evaluate(
    "({ url: location.href, timeOrigin: performance.timeOrigin, readyState: document.readyState })",
    { timeoutMs, signal },
  );
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("document state query returned an unexpected value");
  }
  const record = value as Record<string, unknown>;
  return {
    url: typeof record.url === "string" ? record.url : "",
    timeOrigin: typeof record.timeOrigin === "number" ? record.timeOrigin : 0,
    readyState: typeof record.readyState === "string" ? record.readyState : "",
  };
}

function isReadyState(state: string): boolean {
  return state === "interactive" || state === "complete";
}

/**
 * 导航并在有界时间内等待就绪。
 * 超时如实返回 ready:false / timedOut:true，不把超时包装成成功。
 */
export async function navigate(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const targetUrl = normalizeUrl(typeof args.url === "string" ? args.url : "");
  const startedAt = Date.now();
  const previous = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  const result = await driver.target().navigate(targetUrl, { timeoutMs, signal });
  if (result.errorText) throw new Error(`navigation failed: ${result.errorText}`);

  const deadline = startedAt + timeoutMs;
  let state = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error(`navigation canceled: ${targetUrl}`);
    const navigated = !!state && (!previous || state.url !== previous.url || state.timeOrigin !== previous.timeOrigin);
    if (state && navigated && isReadyState(state.readyState)) {
      return {
        url: targetUrl,
        ready: true,
        readyState: state.readyState,
        navigated: true,
        timedOut: false,
        waitedMs: Date.now() - startedAt,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    state = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  }
  return {
    url: targetUrl,
    ready: false,
    readyState: state?.readyState ?? "",
    navigated: !!state && (!previous || state.url !== previous.url || state.timeOrigin !== previous.timeOrigin),
    timedOut: true,
    waitedMs: Date.now() - startedAt,
  };
}

/** 测试/内部复用的 URL 规整。 */
export { normalizeUrl };
