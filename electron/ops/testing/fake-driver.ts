import type {
  AxNode,
  AxOptions,
  ConsoleEvent,
  Driver,
  DriverEvent,
  DriverEventSource,
  EvalOptions,
  FileInputOptions,
  FrameInfo,
  FrameOrigin,
  InputDriver,
  Json,
  MouseEventInput,
  NavigateResult,
  Point,
  ScreenshotOptions,
  TargetDriver,
  ViewportDriver,
  ViewportInfo,
  WheelEventInput,
} from "../../shared/types.js";
import { keyDefinition, keyStrokes, modifierBit } from "../../driver/keys.js";

export interface DriverCall {
  method: string;
  args: unknown;
}

export interface FakeDriverOptions {
  evaluate?: (script: string, opts?: EvalOptions) => Json | Promise<Json>;
  screenshot?: (opts?: ScreenshotOptions) => Uint8Array | Promise<Uint8Array>;
  viewport?: ViewportInfo;
  navigate?: (url: string) => NavigateResult | Promise<NavigateResult>;
  accessibility?: (opts?: AxOptions) => AxNode | Promise<AxNode>;
  frames?: (script: string, frameId: string) => Json | Promise<Json>;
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
  private accessibilityImpl: (opts?: AxOptions) => AxNode | Promise<AxNode>;
  private framesImpl: (script: string, frameId: string) => Json | Promise<Json>;
  private frameOrigin: Point = { x: 0, y: 0 };
  private frameId = "frame-child";

  constructor(options: FakeDriverOptions = {}) {
    this.evaluateImpl = options.evaluate ?? (() => null);
    this.screenshotImpl = options.screenshot ?? (() => new Uint8Array([137, 80, 78, 71]));
    this.viewportValue = options.viewport ?? { width: 800, height: 600, scrollX: 0, scrollY: 0 };
    this.navigateImpl = options.navigate ?? (() => ({ frameId: "frame", loaderId: "loader" }));
    this.accessibilityImpl = options.accessibility ?? (() => ({ role: "generic" }));
    this.framesImpl = options.frames ?? (() => null);
    const input: InputDriver = {
      mouse: async (event: MouseEventInput) => {
        this.record("input.mouse", event);
      },
      wheel: async (event: WheelEventInput) => {
        this.record("input.wheel", event);
      },
      insertText: async (text: string) => {
        this.record("input.insertText", text);
      },
      pressKey: async (name: string, modifiers = 0) => {
        const definition = keyDefinition(name);
        if (!definition) throw new Error(`unsupported key: ${name}`);
        this.record("input.pressKey", { name, modifiers: modifiers || modifierBit(name) });
        for (const stroke of keyStrokes(definition, modifiers)) this.record("input.key", stroke);
      },
    };
    const viewport: ViewportDriver = {
      info: async () => {
        this.record("viewport.info", undefined);
        return this.viewportValue;
      },
    };
    const frames = {
      list: async (): Promise<FrameInfo[]> => {
        this.record("frames.list", undefined);
        return [{ frameId: "frame-main", url: "about:blank" }, { frameId: this.frameId, url: "about:blank" }];
      },
      resolve: async (selector: string): Promise<FrameOrigin> => {
        this.record("frames.resolve", selector);
        return { frameId: this.frameId, originX: this.frameOrigin.x, originY: this.frameOrigin.y };
      },
      evaluate: async (frameId: string, script: string, opts?: EvalOptions): Promise<Json> => {
        this.record("frames.evaluate", { frameId, script, opts });
        return this.framesImpl(script, frameId);
      },
    };
    const files = {
      setInputFiles: async (opts: FileInputOptions): Promise<void> => {
        this.record("files.setInputFiles", opts);
      },
    };
    this.targetDriver = {
      input,
      viewport,
      frames,
      files,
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
      accessibility: async (opts?: AxOptions): Promise<AxNode> => {
        this.record("accessibility", opts);
        return this.accessibilityImpl(opts);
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

  /** 设置 iframe 内容盒原点（iframe_click 换算坐标用）。 */
  setFrameOrigin(point: Point): void {
    this.frameOrigin = point;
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
