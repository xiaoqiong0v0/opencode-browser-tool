import type { WebContents } from "electron";
import type {
  AxNode,
  AxOptions,
  EvalOptions,
  FileDriver,
  FileInputOptions,
  InputDriver,
  Json,
  NavigateResult,
  ScreenshotOptions,
  TargetDriver,
  ViewportDriver,
} from "../shared/types.js";
import { ElectronAccessibility } from "./accessibility.js";
import type { CommandBus, CommandOptions } from "./cdp.js";
import { ElectronDom } from "./dom.js";
import { ElectronFrames } from "./frame.js";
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
  readonly frames: ElectronFrames;
  readonly files: ElectronFiles;
  private readonly dom: ElectronDom;
  private readonly ax: ElectronAccessibility;

  constructor(
    private readonly bus: CommandBus,
    contents: WebContents,
  ) {
    this.input = new ElectronInput(bus, contents);
    this.viewport = new ElectronViewport(bus);
    this.dom = new ElectronDom(bus);
    this.frames = new ElectronFrames(bus);
    this.ax = new ElectronAccessibility(bus);
    this.files = new ElectronFiles(this.dom);
  }

  evaluate(script: string, opts: EvalOptions = {}): Promise<Json> {
    return evaluateScript(this.bus, script, opts);
  }

  screenshot(opts: ScreenshotOptions = {}): Promise<Uint8Array> {
    return capture(this.bus, opts);
  }

  accessibility(opts: AxOptions = {}): Promise<AxNode> {
    const options: CommandOptions = { timeoutMs: opts.timeoutMs, signal: opts.signal };
    return this.ax.tree(
      async (selector, commandOptions) => {
        const nodeId = await this.dom.querySelector(selector, commandOptions);
        return nodeId > 0 ? this.dom.backendNodeId(nodeId, commandOptions) : 0;
      },
      opts.selector ?? "",
      options,
    );
  }

  async navigate(url: string, opts: CommandOptions = {}): Promise<NavigateResult> {
    this.frames.reset();
    const response = await this.bus.send<NavigateResponse>("Page.navigate", { url }, opts);
    return {
      frameId: response.frameId,
      loaderId: response.loaderId,
      errorText: response.errorText,
    };
  }
}

/** 文件输入原语：选择器 → 节点 → 挂载本机文件。 */
class ElectronFiles implements FileDriver {
  constructor(private readonly dom: ElectronDom) {}

  async setInputFiles(opts: FileInputOptions): Promise<void> {
    const commandOptions: CommandOptions = { timeoutMs: opts.timeoutMs, signal: opts.signal };
    const nodeId = await this.dom.querySelector(opts.selector, commandOptions);
    if (nodeId <= 0) throw new Error(`element not found: ${opts.selector}`);
    await this.dom.setFileInputFiles(nodeId, opts.files, commandOptions);
  }
}
