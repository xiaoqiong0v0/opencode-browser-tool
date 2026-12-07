import type {
  ConsoleEvent,
  Driver,
  DriverEvent,
  DriverEventSource,
  EvalOptions,
  InputDriver,
  Json,
  KeyEventInput,
  MouseEventInput,
  NavigateResult,
  ScreenshotOptions,
  TargetDriver,
  ViewportDriver,
  ViewportInfo,
} from "../../shared/types.js";

export interface DriverCall {
  method: string;
  args: unknown;
}

export interface FakeDriverOptions {
  evaluate?: (script: string, opts?: EvalOptions) => Json | Promise<Json>;
  screenshot?: (opts?: ScreenshotOptions) => Uint8Array | Promise<Uint8Array>;
  viewport?: ViewportInfo;
  navigate?: (url: string) => NavigateResult | Promise<NavigateResult>;
}

/** 可编排的假 Driver：记录调用，覆盖 Driver 接口全部方法。 */
export class FakeDriver implements Driver {
  readonly calls: DriverCall[] = [];
  readonly events: FakeEventSource = new FakeEventSource();
  private readonly targetDriver: TargetDriver;
  private closed = false;
  private evaluateImpl: (script: string, opts?: EvalOptions) => Json | Promise<Json>;
  private screenshotImpl: (opts?: ScreenshotOptions) => Uint8Array | Promise<Uint8Array>;
  private viewportValue: ViewportInfo;
  private navigateImpl: (url: string) => NavigateResult | Promise<NavigateResult>;

  constructor(options: FakeDriverOptions = {}) {
    this.evaluateImpl = options.evaluate ?? (() => null);
    this.screenshotImpl = options.screenshot ?? (() => new Uint8Array([137, 80, 78, 71]));
    this.viewportValue = options.viewport ?? { width: 800, height: 600, scrollX: 0, scrollY: 0 };
    this.navigateImpl = options.navigate ?? (() => ({ frameId: "frame", loaderId: "loader" }));
    const input: InputDriver = {
      mouse: async (event: MouseEventInput) => {
        this.record("input.mouse", event);
      },
      insertText: async (text: string) => {
        this.record("input.insertText", text);
      },
      key: async (event: KeyEventInput) => {
        this.record("input.key", event);
      },
    };
    const viewport: ViewportDriver = {
      info: async () => {
        this.record("viewport.info", undefined);
        return this.viewportValue;
      },
    };
    this.targetDriver = {
      input,
      viewport,
      evaluate: async (script: string, opts?: EvalOptions): Promise<Json> => {
        this.record("evaluate", { script, opts });
        return this.evaluateImpl(script, opts);
      },
      screenshot: async (opts?: ScreenshotOptions): Promise<Uint8Array> => {
        this.record("screenshot", opts);
        return this.screenshotImpl(opts);
      },
      navigate: async (url: string): Promise<NavigateResult> => {
        this.record("navigate", url);
        return this.navigateImpl(url);
      },
    };
  }

  setEvaluate(handler: (script: string, opts?: EvalOptions) => Json | Promise<Json>): void {
    this.evaluateImpl = handler;
  }

  setScreenshot(handler: (opts?: ScreenshotOptions) => Uint8Array | Promise<Uint8Array>): void {
    this.screenshotImpl = handler;
  }

  setViewport(value: ViewportInfo): void {
    this.viewportValue = value;
  }

  target(): TargetDriver {
    return this.targetDriver;
  }

  isReady(): boolean {
    return !this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.record("close", undefined);
  }

  emit(event: DriverEvent): void {
    this.events.emit(event);
  }

  emitConsole(event: Omit<ConsoleEvent, "type"> & { type?: "console" | "exception" }): void {
    this.events.emit({ ...event, type: event.type ?? "console" });
  }

  callsOf(method: string): DriverCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  private record(method: string, args: unknown): void {
    this.calls.push({ method, args });
  }
}

class FakeEventSource implements DriverEventSource {
  private readonly handlers = new Set<(event: DriverEvent) => void>();

  subscribe(handler: (event: DriverEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  emit(event: DriverEvent): void {
    for (const handler of this.handlers) handler(event);
  }
}
