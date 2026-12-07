import type { AxNode, StringMap } from "../shared/types.js";
import type { CommandBus, CommandOptions } from "./cdp.js";

/** 树深度上限（与 1.x 一致：超出即截断）。 */
const AX_MAX_DEPTH = 64;
/** 输出节点总数上限（与 1.x 一致）。 */
const AX_MAX_NODES = 5000;
/** 拼接文本上限（与 1.x 一致）。 */
const TEXT_MAX_LEN = 120;

interface AxValue {
  value?: unknown;
}

interface RawAxNode {
  nodeId?: string;
  parentId?: string;
  backendDOMNodeId?: number;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  value?: AxValue;
}

interface FullTreeResponse {
  nodes?: RawAxNode[];
}

/** 节点输出预算：触顶只截断，不抛错。 */
class AxBudget {
  emitted = 0;
  truncated = false;

  take(): boolean {
    if (this.emitted >= AX_MAX_NODES) {
      this.truncated = true;
      return false;
    }
    this.emitted += 1;
    return true;
  }
}

function stringValue(raw: AxValue | undefined): string {
  if (!raw) return "";
  return typeof raw.value === "string" ? raw.value : "";
}

/** CDP 的 value 可能是字符串/数字/布尔；统一转字符串，空串不输出。 */
function valueText(raw: AxValue | undefined): string {
  if (!raw) return "";
  const value = raw.value;
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return String(value);
  return "";
}

/**
 * CDP 可访问性节点 → `{role,name,value,children}` 树。
 *
 * 与 1.x 的过滤口径一致：ignored / 空 role / InlineTextBox / 无名 generic 不输出，
 * 其子树提升到父级；StaticText 文本按顺序拼接到最近的输出祖先。
 */
function buildTree(nodes: RawAxNode[], rootId?: string): AxNode | null {
  const byId = new Map<string, RawAxNode>();
  const childrenOf = new Map<string, string[]>();
  for (const node of nodes) {
    const id = node.nodeId ?? "";
    if (!id) continue;
    byId.set(id, node);
    const parent = node.parentId ?? "";
    if (parent) {
      const list = childrenOf.get(parent);
      if (list) list.push(id);
      else childrenOf.set(parent, [id]);
    }
  }

  const budget = new AxBudget();

  const convert = (id: string, depth: number): AxNode[] => {
    if (depth > AX_MAX_DEPTH) {
      budget.truncated = true;
      return [];
    }
    const node = byId.get(id);
    if (!node) return [];
    const childNodes: AxNode[] = [];
    for (const childId of childrenOf.get(id) ?? []) {
      childNodes.push(...convert(childId, depth + 1));
    }
    // StaticText 子节点合并进本节点名称，不单独输出（避免逐字符重复）。
    let merged = "";
    const kept: AxNode[] = [];
    const statics: AxNode[] = [];
    for (const child of childNodes) {
      if (child.role === "StaticText") {
        merged += child.name ?? "";
        statics.push(child);
      } else {
        kept.push(child);
      }
    }
    const role = stringValue(node.role);
    const own = stringValue(node.name);
    const name = own || merged.trim().slice(0, TEXT_MAX_LEN);
    const skip =
      node.ignored === true || !role || role === "InlineTextBox" || (role === "generic" && !name);
    if (skip) {
      // 未输出的节点不吞文本：StaticText 交回上层继续冒泡。
      kept.push(...statics);
      return kept;
    }
    if (!budget.take()) {
      kept.push(...statics);
      return kept;
    }
    const out: AxNode = { role };
    if (name) out.name = name;
    const value = valueText(node.value);
    if (value) out.value = value;
    if (kept.length > 0) out.children = kept;
    return [out];
  };

  const roots: string[] = [];
  if (rootId && byId.has(rootId)) {
    roots.push(rootId);
  } else if (!rootId) {
    for (const node of nodes) {
      if (!node.nodeId) continue;
      if (!node.parentId) roots.push(node.nodeId);
    }
  }
  for (const root of roots) {
    const out = convert(root, 0);
    if (out.length === 1) return out[0];
    // 根被过滤但提升了多个孩子：合成虚拟根（与 1.x 一致）。
    if (out.length > 1) return { role: "generic", children: out };
  }
  return null;
}

/** 在整棵树里找命中 DOM 节点的 AX 节点：优先非 ignored 的那个。 */
function pickTargetNode(nodes: RawAxNode[], backendNodeId: number): string | undefined {
  if (!backendNodeId) return undefined;
  let ignoredMatch: string | undefined;
  for (const node of nodes) {
    if (!node.nodeId) continue;
    if (node.backendDOMNodeId !== backendNodeId) continue;
    if (node.ignored !== true) return node.nodeId;
    ignoredMatch ??= node.nodeId;
  }
  return ignoredMatch;
}

/**
 * 可访问性树原语。
 *
 * 无 selector：整页 `getFullAXTree`；有 selector：DOM 定位节点 → backendNodeId →
 * 在整页快照里显式以该节点为根取子树（1.x 实测 getPartialAXTree 拿不到完整后代）。
 */
export class ElectronAccessibility {
  constructor(private readonly bus: CommandBus) {}

  async tree(
    backendNodeIdOf: (selector: string, opts: CommandOptions) => Promise<number>,
    selector: string,
    opts: CommandOptions = {},
  ): Promise<AxNode> {
    let targetId: string | undefined;
    if (selector) {
      const backendId = await backendNodeIdOf(selector, opts);
      if (!backendId) throw new Error(`element not found: ${selector}`);
      const full = await this.fetchFull(opts);
      targetId = pickTargetNode(full, backendId);
      if (!targetId) throw new Error("no accessibility nodes");
      return this.finish(full, targetId);
    }
    const full = await this.fetchFull(opts);
    return this.finish(full, undefined);
  }

  private async fetchFull(opts: CommandOptions): Promise<RawAxNode[]> {
    const response = await this.bus.send<FullTreeResponse & StringMap>(
      "Accessibility.getFullAXTree",
      {},
      opts,
    );
    return Array.isArray(response.nodes) ? (response.nodes as RawAxNode[]) : [];
  }

  private finish(nodes: RawAxNode[], rootId: string | undefined): AxNode {
    if (nodes.length === 0) throw new Error("no accessibility nodes");
    const tree = buildTree(nodes, rootId);
    if (!tree) throw new Error("no accessibility nodes");
    return tree;
  }
}
