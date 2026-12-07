import type { Driver, Json } from "../shared/types.js";
import { mainEvaluator, pollUntil, str } from "./selector.js";

/** 元素状态：存在/可见/启用/位置尺寸/文本。 */
function elementStateExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    let el;
    try { el = document.querySelector(${literal}); } catch (error) { return { exists: false }; }
    if (!el) return { exists: false };
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const visible = r.width > 0 && r.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    return {
      exists: true,
      visible,
      enabled: !el.disabled,
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || "").slice(0, 500),
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
    };
  })()`;
}

export async function elementState(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  return mainEvaluator(driver)(elementStateExpression(selector), timeoutMs, signal);
}

/** `<select>` 选项列表：value/text/selected；非 select 返回空列表。 */
function dropdownExpression(selector: string): string {
  const literal = JSON.stringify(selector);
  return `(() => {
    let el;
    try { el = document.querySelector(${literal}); } catch (error) { return { options: [] }; }
    if (!el || !el.options) return { options: [] };
    return {
      options: Array.from(el.options).map((o) => ({ value: o.value, text: o.text, selected: !!o.selected })),
    };
  })()`;
}

export async function dropdownOptions(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  return mainEvaluator(driver)(dropdownExpression(selector), timeoutMs, signal);
}

/** 可见 HTML 默认值（与 1.x 一致）。 */
export const DEFAULT_HTML_MAX_LENGTH = 20_000;
export const DEFAULT_REMOVE_SCRIPTS = true;
export const DEFAULT_REMOVE_COMMENTS = false;

function visibleHtmlExpression(
  selector: string,
  removeScripts: boolean,
  removeComments: boolean,
  maxLength: number,
): string {
  const selectorLiteral = selector ? JSON.stringify(selector) : "null";
  return `(() => {
    try {
      const sel = ${selectorLiteral};
      const root = sel ? document.querySelector(sel) : document.documentElement;
      if (!root) return { error: "element not found" };
      const clone = root.cloneNode(true);
      if (${removeScripts} && clone.querySelectorAll) {
        const scripts = clone.querySelectorAll("script");
        for (let i = 0; i < scripts.length; i++) scripts[i].parentNode.removeChild(scripts[i]);
      }
      if (${removeComments} && document.createTreeWalker) {
        const walker = document.createTreeWalker(clone, NodeFilter.SHOW_COMMENT, null);
        const comments = [];
        while (walker.nextNode()) comments.push(walker.currentNode);
        for (let j = 0; j < comments.length; j++) comments[j].parentNode.removeChild(comments[j]);
      }
      let html = clone.innerHTML;
      let truncated = false;
      if (html.length > ${maxLength}) { html = html.slice(0, ${maxLength}); truncated = true; }
      return { html, truncated };
    } catch (error) { return { error: String(error) }; }
  })()`;
}

/** get_visible_html：可见 HTML（selector 可选；默认去 script、保留注释、截断 20000）。 */
export async function visibleHtml(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  const removeScripts = args.removeScripts === true ? true : args.removeScripts === false ? false : DEFAULT_REMOVE_SCRIPTS;
  const removeComments =
    args.removeComments === true ? true : args.removeComments === false ? false : DEFAULT_REMOVE_COMMENTS;
  const maxLength = typeof args.maxLength === "number" && args.maxLength > 0
    ? Math.trunc(args.maxLength)
    : typeof args.maxLength === "string" && Number(args.maxLength) > 0
      ? Math.trunc(Number(args.maxLength))
      : DEFAULT_HTML_MAX_LENGTH;
  const value = await mainEvaluator(driver)(
    visibleHtmlExpression(selector, removeScripts, removeComments, maxLength),
    timeoutMs,
    signal,
  );
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (typeof record.error === "string") throw new Error(record.error);
    return {
      html: typeof record.html === "string" ? record.html : "",
      truncated: record.truncated === true,
    };
  }
  return { html: "", truncated: false };
}

/** wait_for_selector：有界轮询；超时返回 `{found:false}`（与 1.x 一致，不抛错）。 */
export async function waitForSelector(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  if (!selector) throw new Error("selector is required");
  const evaluate = mainEvaluator(driver);
  const found = await pollUntil(
    async () => {
      const value = await evaluate(`!!document.querySelector(${JSON.stringify(selector)})`, timeoutMs, signal);
      return value === true;
    },
    timeoutMs,
    100,
    signal,
  );
  return { found };
}

/** get_accessibility_tree：整页或元素子树（结构见 Driver AxNode）。 */
export async function accessibility(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = str(args.selector);
  const node = await driver.target().accessibility({ selector, timeoutMs, signal });
  return node as unknown as Json;
}
