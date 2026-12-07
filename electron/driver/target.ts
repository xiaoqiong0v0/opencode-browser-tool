import type {
  EvalOptions,
  InputDriver,
  Json,
  NavigateResult,
  ScreenshotOptions,
  TargetDriver,
  ViewportDriver,
} from "../shared/types.js";
import type { CommandBus, CommandOptions } from "./cdp.js";
import { ElectronInput } from "./input.js";
import { evaluateScript } from "./runtime.js";
import { capture } from "./screenshot.js";
import { ElectronViewport } from "./viewport.js";

interface NavigateResponse {
  frameId?: string;
  loaderId?: string;
  errorText?: string;
}

/** 页面目标：把 Driver 的语义方法映射到 CDP 原语。 */
export class ElectronTarget implements TargetDriver {
  readonly input: InputDriver;
  readonly viewport: ViewportDriver;

  constructor(private readonly bus: CommandBus) {
    this.input = new ElectronInput(bus);
    this.viewport = new ElectronViewport(bus);
  }

  evaluate(script: string, opts: EvalOptions = {}): Promise<Json> {
    return evaluateScript(this.bus, script, opts);
  }

  screenshot(opts: ScreenshotOptions = {}): Promise<Uint8Array> {
    return capture(this.bus, opts);
  }

  async navigate(url: string, opts: CommandOptions = {}): Promise<NavigateResult> {
    const response = await this.bus.send<NavigateResponse>("Page.navigate", { url }, opts);
    return {
      frameId: response.frameId,
      loaderId: response.loaderId,
      errorText: response.errorText,
    };
  }
}
