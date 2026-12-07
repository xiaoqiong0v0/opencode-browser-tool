import type { ConsoleEvent, DriverEvent, DriverEventSource, NetworkEventData } from "../shared/types.js";
import type { CommandBus } from "./cdp.js";

interface RemoteObject {
  type?: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  unserializableValue?: string;
}

interface ConsoleParams {
  type?: string;
  args?: RemoteObject[];
  timestamp?: number;
  stackTrace?: { callFrames?: Array<{ url?: string; lineNumber?: number; functionName?: string }> };
}

interface ExceptionParams {
  timestamp?: number;
  exceptionDetails?: {
    text?: string;
    url?: string;
    lineNumber?: number;
    exception?: RemoteObject;
  };
}

interface LogEntryParams {
  entry?: {
    level?: string;
    text?: string;
    timestamp?: number;
    url?: string;
    lineNumber?: number;
    source?: string;
  };
}

interface NetworkRequestParams {
  requestId?: string;
  type?: string;
  initiator?: {
    type?: string;
    url?: string;
    lineNumber?: number;
    stack?: { callFrames?: Array<{ url?: string; lineNumber?: number }> };
  };
  request?: {
    method?: string;
    url?: string;
    headers?: { [key: string]: unknown };
  };
  timestamp?: number;
}

interface NetworkResponseParams {
  requestId?: string;
  type?: string;
  response?: {
    url?: string;
    status?: number;
    headers?: { [key: string]: unknown };
    mimeType?: string;
  };
  timestamp?: number;
}

interface NetworkFailedParams {
  requestId?: string;
  errorText?: string;
  timestamp?: number;
}

interface FrameNavigatedParams {
  frame?: { id?: string; parentId?: string; url?: string };
}

interface PendingRequest {
  method: string;
  url: string;
  resourceType: string;
  initiator: string;
  startTs: number;
  headers: Array<[string, string]>;
}

/** 把 CDP RemoteObject 转成可读文本，不依赖页面注入。 */
function remoteText(value: RemoteObject | undefined): string {
  if (!value) return "";
  if (typeof value.value === "string") return value.value;
  if (value.value !== undefined) {
    try {
      return JSON.stringify(value.value);
    } catch {
      return String(value.value);
    }
  }
  if (value.unserializableValue) return value.unserializableValue;
  return value.description ?? value.type ?? "";
}

function normalizeLevel(raw: string | undefined): string {
  const level = (raw ?? "log").toLowerCase();
  if (level === "warning") return "warn";
  if (level === "verbose") return "debug";
  if (level === "assert") return "error";
  return level;
}

/** CDP 资源类型 → 契约 type。 */
export function normalizeNetworkType(raw: string | undefined): string {
  switch ((raw ?? "other").toLowerCase()) {
    case "document":
      return "doc";
    case "xhr":
      return "xhr";
    case "fetch":
      return "fetch";
    case "script":
      return "script";
    case "image":
      return "image";
    case "font":
      return "font";
    default:
      return "other";
  }
}

/** CDP Initiator → `<type> <url>:<line>`（脚本栈优先取首帧）。 */
export function initiatorText(init: NetworkRequestParams["initiator"]): string {
  if (!init) return "other";
  const type = init.type ?? "other";
  const frame = init.stack?.callFrames?.[0];
  const frameUrl = frame?.url ?? "";
  const url = frameUrl || init.url || "";
  const line = frameUrl ? frame?.lineNumber ?? 0 : init.lineNumber ?? 0;
  return url ? `${type} ${url}:${line}` : "other";
}

/** headers 对象（值可能是字符串/数组）→ 扁平对列表。 */
function headerPairs(raw: { [key: string]: unknown } | undefined): Array<[string, string]> {
  if (!raw) return [];
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) out.push([key, value.map(String).join(", ")]);
    else out.push([key, String(value)]);
  }
  return out;
}

/**
 * 引擎事件源：只把 CDP 事件转成稳定的 DriverEvent，不做过滤/聚合/持久化。
 * 过滤、预算、分组、脱敏属于 Ops。
 */
export class ElectronEventSource implements DriverEventSource {
  private readonly handlers = new Set<(event: DriverEvent) => void>();
  private readonly pending = new Map<string, PendingRequest>();
  private unsubscribeMessages: (() => void) | null = null;
  private mainFrameId = "";

  constructor(
    private readonly bus: CommandBus,
    private readonly tabId = 0,
  ) {}

  /** 启用事件域并开始转发；失败向上抛，不静默降级。 */
  async enable(): Promise<void> {
    if (this.unsubscribeMessages) return;
    await this.bus.send("Runtime.enable");
    await this.bus.send("Log.enable");
    await this.bus.send("Page.enable");
    await this.bus.send("Network.enable");
    this.unsubscribeMessages = this.bus.onMessage((method, params) => {
      this.handleMessage(method, params);
    });
  }

  subscribe(handler: (event: DriverEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  dispose(): void {
    this.unsubscribeMessages?.();
    this.unsubscribeMessages = null;
    this.pending.clear();
    this.handlers.clear();
  }

  private emit(event: DriverEvent): void {
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch {
        // 订阅者异常不得中断事件转发。
      }
    }
  }

  private handleMessage(method: string, raw: unknown): void {
    if (method === "Runtime.consoleAPICalled") {
      const params = raw as ConsoleParams;
      const text = (params.args ?? []).map(remoteText).join(" ");
      const frame = params.stackTrace?.callFrames?.[0];
      const event: ConsoleEvent = {
        type: "console",
        level: normalizeLevel(params.type),
        text,
        timestamp: params.timestamp ?? Date.now(),
        source: frame?.url || frame?.functionName || "console",
        url: frame?.url,
        line: typeof frame?.lineNumber === "number" ? frame.lineNumber + 1 : undefined,
        tab: this.tabId,
      };
      this.emit(event);
      return;
    }
    if (method === "Log.entryAdded") {
      const entry = (raw as LogEntryParams).entry;
      if (!entry) return;
      const source = entry.source ?? "log";
      this.emit({
        type: "console",
        level: normalizeLevel(entry.level),
        text: entry.text ?? "",
        timestamp: entry.timestamp ?? Date.now(),
        source,
        url: entry.url,
        line: entry.lineNumber,
        tab: this.tabId,
        internal: source === "violation" || source === "deprecation",
      });
      return;
    }
    if (method === "Runtime.exceptionThrown") {
      const details = (raw as ExceptionParams).exceptionDetails;
      const text = details?.exception?.description || details?.text || "Uncaught exception";
      this.emit({
        type: "exception",
        level: "error",
        text,
        timestamp: (raw as ExceptionParams).timestamp ?? Date.now(),
        source: "exception",
        url: details?.url,
        line: typeof details?.lineNumber === "number" ? details.lineNumber + 1 : undefined,
        tab: this.tabId,
      });
      return;
    }
    if (method === "Page.loadEventFired") {
      this.emit({ type: "load", timestamp: Date.now(), tab: this.tabId });
      return;
    }
    if (method === "Page.frameNavigated") {
      const frame = (raw as FrameNavigatedParams).frame;
      if (!frame?.id) return;
      if (!frame.parentId) {
        // 主帧导航：首次记录主 frame id，之后只认同一 frame。
        if (!this.mainFrameId) this.mainFrameId = frame.id;
        if (frame.id === this.mainFrameId) {
          this.emit({ type: "navigation", url: frame.url, timestamp: Date.now(), tab: this.tabId });
        }
      }
      return;
    }
    if (method === "Network.requestWillBeSent") {
      this.onRequestStarted(raw as NetworkRequestParams);
      return;
    }
    if (method === "Network.responseReceived") {
      this.onResponse(raw as NetworkResponseParams);
      return;
    }
    if (method === "Network.loadingFailed") {
      this.onFailed(raw as NetworkFailedParams);
      return;
    }
    if (method === "Network.loadingFinished") {
      const requestId = (raw as { requestId?: string }).requestId;
      if (requestId) this.pending.delete(requestId);
    }
  }

  private onRequestStarted(params: NetworkRequestParams): void {
    const requestId = params.requestId;
    const url = params.request?.url ?? "";
    if (!requestId || !url) return;
    this.pending.set(requestId, {
      method: params.request?.method ?? "GET",
      url,
      resourceType: normalizeNetworkType(params.type),
      initiator: initiatorText(params.initiator),
      startTs: Date.now(),
      headers: headerPairs(params.request?.headers),
    });
    if (this.pending.size > 4096) {
      const oldest = this.pending.keys().next().value;
      if (oldest) this.pending.delete(oldest);
    }
  }

  private onResponse(params: NetworkResponseParams): void {
    const requestId = params.requestId;
    const response = params.response;
    if (!requestId || !response) return;
    const pending = this.pending.get(requestId);
    this.pending.delete(requestId);
    const url = response.url || pending?.url || "";
    if (!url) return;
    const headers = [...(pending?.headers ?? []), ...headerPairs(response.headers)];
    const event: NetworkEventData = {
      type: "network",
      method: pending?.method ?? "GET",
      url,
      status: typeof response.status === "number" ? response.status : 0,
      resourceType: pending?.resourceType ?? normalizeNetworkType(params.type),
      initiator: pending?.initiator ?? "other",
      durationMs: pending ? Math.max(0, Date.now() - pending.startTs) : 0,
      timestamp: Date.now(),
      tab: this.tabId,
      headers,
    };
    this.emit(event);
  }

  private onFailed(params: NetworkFailedParams): void {
    const requestId = params.requestId;
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    this.pending.delete(requestId);
    if (!pending) return;
    const event: NetworkEventData = {
      type: "network",
      method: pending.method,
      url: pending.url,
      status: 0,
      resourceType: pending.resourceType,
      initiator: pending.initiator,
      durationMs: Math.max(0, Date.now() - pending.startTs),
      failure: params.errorText ?? "net::ERR_FAILED",
      timestamp: Date.now(),
      tab: this.tabId,
      headers: pending.headers,
    };
    this.emit(event);
  }
}
