import type { EvalOptions, Json, PageLoadDriver, PageLoadEvent } from "../shared/types.js";
import { evaluateScript } from "./runtime.js";
import type { CommandBus } from "./cdp.js";

/** 按 tab id 解析该标签的 CDP 总线；标签不存在返回 undefined。 */
export type TabBusResolver = (tabId: number) => CommandBus | undefined;

/**
 * 页面加载完成原语：只提供「加载完成」订阅与「指定 tab 求值」。
 *
 * 不做规则匹配、去重、阈值、持久化；这些属于 Ops。加载事件由 tabs 层在
 * `did-finish-load` 时调用 `notifyLoad` 投递。
 */
export class PageLoadHook implements PageLoadDriver {
  private readonly handlers = new Set<(event: PageLoadEvent) => void>();

  constructor(private readonly resolveBus: TabBusResolver) {}

  onPageLoad(handler: (event: PageLoadEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** tabs 层在 guest `did-finish-load` 时调用。 */
  notifyLoad(tabId: number, url: string): void {
    if (!url) return;
    for (const handler of this.handlers) {
      try {
        handler({ tab: tabId, url });
      } catch {
        // 订阅者异常不得影响页面加载。
      }
    }
  }

  async evaluateInTab(tabId: number, script: string, opts: EvalOptions = {}): Promise<Json> {
    const bus = this.resolveBus(tabId);
    if (!bus) throw new Error(`tab not found: ${tabId}`);
    return evaluateScript(bus, script, opts);
  }

  /** 释放订阅（会话关闭/窗口重建）。 */
  dispose(): void {
    this.handlers.clear();
  }
}
