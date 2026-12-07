import type { EvalOptions, FrameInfo, FrameOrigin, Json, Point, StringMap } from "../shared/types.js";
import type { CommandBus, CommandOptions } from "./cdp.js";
import { evaluateScript, evaluateScriptInContext } from "./runtime.js";

interface FrameTreeNode {
  frame?: { id?: string; parentId?: string; url?: string; name?: string };
  childFrames?: FrameTreeNode[];
}

interface FrameTreeResponse {
  frameTree?: FrameTreeNode;
}

interface DescribeResponse {
  node?: { frameId?: string };
}

interface IsolatedWorldResponse {
  executionContextId?: number;
}

/** 隔离世界名：固定名字复用同一上下文，避免每次调用都新建。 */
const ISOLATED_WORLD = "bt-frame";

function flatten(tree: FrameTreeNode | undefined, output: FrameInfo[] = []): FrameInfo[] {
  const frame = tree?.frame;
  if (frame?.id) {
    output.push({
      frameId: frame.id,
      parentId: frame.parentId,
      url: frame.url ?? "",
      name: frame.name,
    });
  }
  for (const child of tree?.childFrames ?? []) flatten(child, output);
  return output;
}

/** 顶层文档内 iframe 内容盒原点脚本（1.x 同口径：边框 + 内边距偏移）。 */
function originExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    const f = document.querySelector(${literal});
    if (!f) return { error: "iframe not found" };
    const cs = getComputedStyle(f);
    const r = f.getBoundingClientRect();
    return {
      x: r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0),
      y: r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0),
    };
  })()`;
}

/**
 * frame 原语：`Page.getFrameTree` 枚举 frame，`DOM.describeNode` 把 iframe 元素
 * 映射到 frameId，隔离世界执行上下文承载子 frame 内的 DOM 读写。
 *
 * 只返回原始结果；坐标语义、可见性与校验归 Ops。
 */
export class ElectronFrames {
  private readonly contexts = new Map<string, number>();

  constructor(private readonly bus: CommandBus) {}

  async list(opts: CommandOptions = {}): Promise<FrameInfo[]> {
    const response = await this.bus.send<FrameTreeResponse>("Page.getFrameTree", {}, opts);
    return flatten(response.frameTree);
  }

  async resolve(selector: string, opts: CommandOptions = {}): Promise<FrameOrigin> {
    const nodeId = await this.querySelectorNode(selector, opts);
    if (nodeId <= 0) throw new Error(`iframe not found: ${selector}`);
    const described = await this.bus.send<DescribeResponse>("DOM.describeNode", { nodeId }, opts);
    const frameId = described.node?.frameId;
    if (!frameId) throw new Error(`not an iframe element: ${selector}`);
    const origin = await this.originInParent(selector, opts);
    return { frameId, originX: origin.x, originY: origin.y };
  }

  async evaluate(frameId: string, script: string, opts: EvalOptions = {}): Promise<Json> {
    const commandOptions: CommandOptions = { timeoutMs: opts.timeoutMs, signal: opts.signal };
    const contextId = await this.context(frameId, commandOptions);
    try {
      return await evaluateScriptInContext(this.bus, script, contextId, opts);
    } catch (error) {
      // 导航后隔离世界上下文会失效：丢弃缓存重试一次，仍失败则原样上报。
      //
      // `Page.createIsolatedWorld` 按 worldName 幂等（Blink `EnsureDOMWrapperWorld`
      // 复用同一 DOMWrapperWorld）；但导航销毁旧 v8::Context 后，再次调用会让
      // WindowProxy 重建 context 并分配新的 executionContextId。因此这里删缓存后
      // 重取即可；若拿回同一个 id，说明并非导航失效，直接透出原始错误。
      this.contexts.delete(frameId);
      const rebuilt = await this.context(frameId, commandOptions);
      if (rebuilt === contextId) throw error;
      return evaluateScriptInContext(this.bus, script, rebuilt, opts);
    }
  }

  /** 清空上下文缓存（导航/会话切换时调用）。 */
  reset(): void {
    this.contexts.clear();
  }

  private async querySelectorNode(selector: string, opts: CommandOptions): Promise<number> {
    const doc = await this.bus.send<{ root?: { nodeId?: number } }>(
      "DOM.getDocument",
      { depth: 0 },
      opts,
    );
    const rootId = doc.root?.nodeId ?? 0;
    if (rootId <= 0) throw new Error("DOM.getDocument: no root nodeId");
    const found = await this.bus.send<{ nodeId?: number }>(
      "DOM.querySelector",
      { nodeId: rootId, selector },
      opts,
    );
    return found.nodeId ?? 0;
  }

  private async originInParent(selector: string, opts: CommandOptions): Promise<Point> {
    const value = await evaluateScript(this.bus, originExpression(selector), opts);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("iframe geometry query returned an unexpected value");
    }
    const data = value as StringMap;
    if (typeof data.error === "string") throw new Error(data.error);
    return { x: Number(data.x) || 0, y: Number(data.y) || 0 };
  }

  private async context(frameId: string, opts: CommandOptions): Promise<number> {
    const cached = this.contexts.get(frameId);
    if (cached !== undefined) return cached;
    const response = await this.bus.send<IsolatedWorldResponse>(
      "Page.createIsolatedWorld",
      { frameId, worldName: ISOLATED_WORLD },
      opts,
    );
    const contextId = response.executionContextId;
    if (typeof contextId !== "number") throw new Error(`no execution context for frame: ${frameId}`);
    this.contexts.set(frameId, contextId);
    return contextId;
  }
}
