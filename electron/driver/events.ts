import type { ConsoleEvent, DriverEvent, DriverEventSource } from "../shared/types.js";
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
  return level;
}

/**
 * 引擎事件源：只把 CDP 事件转成稳定的 DriverEvent，不做过滤/聚合/持久化。
 * 过滤、预算、分组属于 Ops。
 */
export class ElectronEventSource implements DriverEventSource {
  private readonly handlers = new Set<(event: DriverEvent) => void>();
  private unsubscribeMessages: (() => void) | null = null;

  constructor(private readonly bus: CommandBus) {}

  /** 启用事件域并开始转发；失败向上抛，不静默降级。 */
  async enable(): Promise<void> {
    if (this.unsubscribeMessages) return;
    await this.bus.send("Runtime.enable");
    await this.bus.send("Log.enable");
    await this.bus.send("Page.enable");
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
      };
      this.emit(event);
      return;
    }
    if (method === "Log.entryAdded") {
      const entry = (raw as LogEntryParams).entry;
      if (!entry) return;
      this.emit({
        type: "console",
        level: normalizeLevel(entry.level),
        text: entry.text ?? "",
        timestamp: entry.timestamp ?? Date.now(),
        source: entry.source ?? "log",
        url: entry.url,
        line: entry.lineNumber,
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
      });
      return;
    }
    if (method === "Page.loadEventFired") {
      this.emit({ type: "load", timestamp: Date.now() });
    }
  }
}
