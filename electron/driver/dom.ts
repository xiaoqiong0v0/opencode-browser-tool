import type { StringMap } from "../shared/types.js";
import type { CommandBus, CommandOptions } from "./cdp.js";

interface DocumentResponse {
  root?: { nodeId?: number };
}

interface QueryResponse {
  nodeId?: number;
}

interface DescribeResponse {
  node?: { backendNodeId?: number };
}

/**
 * DOM 节点原语：文件输入挂载 + 选择器 → 节点标识。
 *
 * 只做 CDP 调用与结果解析；路径校验、回读校验与超时语义归 Ops。
 */
export class ElectronDom {
  constructor(private readonly bus: CommandBus) {}

  /** 文档根 nodeId。 */
  async rootNodeId(opts: CommandOptions = {}): Promise<number> {
    const response = await this.bus.send<DocumentResponse>("DOM.getDocument", { depth: 0 }, opts);
    const nodeId = response.root?.nodeId;
    if (typeof nodeId !== "number" || nodeId <= 0) {
      throw new Error("DOM.getDocument: no root nodeId");
    }
    return nodeId;
  }

  /** 在根节点下按 CSS 选择器定位节点；未命中返回 0。 */
  async querySelector(selector: string, opts: CommandOptions = {}): Promise<number> {
    const rootId = await this.rootNodeId(opts);
    const response = await this.bus.send<QueryResponse>(
      "DOM.querySelector",
      { nodeId: rootId, selector },
      opts,
    );
    return typeof response.nodeId === "number" ? response.nodeId : 0;
  }

  /** 节点在后端 DOM 中的稳定标识（可访问性树按它对齐）。 */
  async backendNodeId(nodeId: number, opts: CommandOptions = {}): Promise<number> {
    const response = await this.bus.send<DescribeResponse>("DOM.describeNode", { nodeId }, opts);
    return typeof response.node?.backendNodeId === "number" ? response.node.backendNodeId : 0;
  }

  /** 把本机文件挂到 file input 节点上。 */
  async setFileInputFiles(
    nodeId: number,
    files: string[],
    opts: CommandOptions = {},
  ): Promise<void> {
    await this.bus.send<StringMap>("DOM.setFileInputFiles", { nodeId, files }, opts);
  }
}
