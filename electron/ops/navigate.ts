import type { Driver, Json } from "../shared/types.js";

export interface DocumentState {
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

export async function readDocumentState(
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

function changed(previous: DocumentState | null, next: DocumentState | null): boolean {
  if (!next) return false;
  if (!previous) return true;
  return next.url !== previous.url || next.timeOrigin !== previous.timeOrigin;
}

/**
 * 等待文档身份变化并就绪；超时返回最后一次状态（不包装成成功）。
 * `requireUrlChange` 为 true 时 URL 必须变化（go_back/go_forward 用）。
 */
export async function waitForDocument(
  driver: Driver,
  previous: DocumentState | null,
  timeoutMs: number,
  signal?: AbortSignal,
  options: { requireUrlChange?: boolean } = {},
): Promise<{ state: DocumentState | null; navigated: boolean; timedOut: boolean; waitedMs: number }> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let state = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("navigation canceled");
    const navigated = changed(previous, state) || (!!state && !!previous && state.url !== previous.url);
    const urlChanged = !previous || (!!state && state.url !== previous.url);
    const ready = !!state && isReadyState(state.readyState);
    if (navigated && ready && (!options.requireUrlChange || urlChanged)) {
      return { state, navigated: true, timedOut: false, waitedMs: Date.now() - startedAt };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    state = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  }
  return {
    state,
    navigated: changed(previous, state),
    timedOut: true,
    waitedMs: Date.now() - startedAt,
  };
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
  const previous = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  const result = await driver.target().navigate(targetUrl, { timeoutMs, signal });
  if (result.errorText) throw new Error(`navigation failed: ${result.errorText}`);
  const waited = await waitForDocument(driver, previous, timeoutMs, signal);
  return {
    url: targetUrl,
    ready: !waited.timedOut && !!waited.state,
    readyState: waited.state?.readyState ?? "",
    navigated: waited.navigated,
    timedOut: waited.timedOut,
    waitedMs: waited.waitedMs,
  };
}

/** go_back：无历史由 Driver 明确报错；有界等待，超时如实返回。 */
export async function goBack(
  driver: Driver,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const previous = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  await driver.history.back({ timeoutMs, signal });
  const waited = await waitForDocument(driver, previous, timeoutMs, signal, { requireUrlChange: true });
  return {
    back: true,
    url: waited.state?.url ?? "",
    ready: !waited.timedOut,
    readyState: waited.state?.readyState ?? "",
    navigated: waited.navigated,
    timedOut: waited.timedOut,
    waitedMs: waited.waitedMs,
  };
}

/** go_forward：无前进历史明确报错。 */
export async function goForward(
  driver: Driver,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const previous = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  await driver.history.forward({ timeoutMs, signal });
  const waited = await waitForDocument(driver, previous, timeoutMs, signal, { requireUrlChange: true });
  return {
    forward: true,
    url: waited.state?.url ?? "",
    ready: !waited.timedOut,
    readyState: waited.state?.readyState ?? "",
    navigated: waited.navigated,
    timedOut: waited.timedOut,
    waitedMs: waited.waitedMs,
  };
}

/** reload：等文档重新就绪（URL 可以不变，timeOrigin 必须变化）。 */
export async function reload(
  driver: Driver,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const previous = await readDocumentState(driver, Math.min(timeoutMs, 5000), signal).catch(() => null);
  await driver.history.reload({ timeoutMs, signal });
  const waited = await waitForDocument(driver, previous, timeoutMs, signal);
  return {
    url: waited.state?.url ?? "",
    ready: !waited.timedOut,
    readyState: waited.state?.readyState ?? "",
    navigated: waited.navigated,
    timedOut: waited.timedOut,
    waitedMs: waited.waitedMs,
  };
}

/** stop：停止当前标签的加载（工具栏刷新按钮在加载中变为停止按钮）。 */
export async function stop(driver: Driver): Promise<Json> {
  await driver.history.stop();
  return { stopped: true };
}

/** 测试/内部复用的 URL 规整。 */
export { normalizeUrl };
