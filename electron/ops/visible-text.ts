import type { Driver, Json } from "../shared/types.js";

/** 可见文本：有 selector 取该元素 innerText，否则取 body 全文。 */
export async function visibleText(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = typeof args.selector === "string" ? args.selector.trim() : "";
  if (!selector) {
    const text = await driver.target().evaluate(
      "document.body ? document.body.innerText : \"\"",
      { timeoutMs, signal },
    );
    return { text: typeof text === "string" ? text : "" };
  }
  const selectorLiteral = JSON.stringify(selector);
  const value = await driver.target().evaluate(
    `(() => {
      const el = document.querySelector(${selectorLiteral});
      return el ? el.innerText : null;
    })()`,
    { timeoutMs, signal },
  );
  if (value === null) throw new Error(`element not found: ${selector}`);
  return { text: typeof value === "string" ? value : "" };
}
