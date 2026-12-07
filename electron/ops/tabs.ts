import type { Driver, Json } from "../shared/types.js";
import { click } from "./click.js";

/** list_tabs：0 基索引由数组顺序表达。 */
export async function listTabs(driver: Driver): Promise<Json> {
  return { tabs: driver.tabs.list() } as unknown as Json;
}

/** switch_tab：必须显式给 index，切换不重载；越界/非法值明确报错。 */
export async function switchTab(driver: Driver, args: Record<string, unknown>): Promise<Json> {
  if (args.index === undefined || args.index === null) throw new Error("index is required");
  const index = Number(args.index);
  if (!Number.isInteger(index)) throw new Error(`tab index must be an integer, got: ${args.index}`);
  const result = await driver.tabs.switchTo(index);
  return { switched: true, index: result.index, url: result.url };
}

/** new_tab：url 必填，返回新索引。 */
export async function newTab(driver: Driver, args: Record<string, unknown>): Promise<Json> {
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) throw new Error("url is required");
  const result = await driver.tabs.create(url);
  return { opened: true, index: result.index, url: result.url };
}

/** close_tab：index 缺省/负数关闭当前，越界明确报错。 */
export async function closeTab(driver: Driver, args: Record<string, unknown>): Promise<Json> {
  let index: number | undefined;
  if (args.index !== undefined && args.index !== null) {
    const value = Number(args.index);
    if (!Number.isInteger(value)) throw new Error(`tab index must be an integer, got: ${args.index}`);
    index = value < 0 ? undefined : value;
  }
  const result = await driver.tabs.closeTab(index);
  return { closed: true, index: result.closed, active: result.active, count: result.count };
}

/**
 * click_and_switch_tab：点击后等新 tab 出现（有界超时）再切换。
 * 超时如实报错，不把「没有新标签」包装成成功。
 */
export async function clickAndSwitchTab(
  driver: Driver,
  args: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Json> {
  const selector = typeof args.selector === "string" ? args.selector : "";
  if (!selector) throw new Error("selector is required");
  const previousCount = driver.tabs.list().length;
  const clicked = (await click(driver, args, timeoutMs, signal)) as Record<string, unknown>;
  const waitMs = Math.min(Math.max(Math.floor(timeoutMs), 100), 10_000);
  const created = await driver.tabs.waitForNewTab(previousCount, waitMs, signal);
  const switched = await driver.tabs.switchTo(created.index);
  return {
    clicked: clicked.clicked === true,
    x: typeof clicked.x === "number" ? clicked.x : 0,
    y: typeof clicked.y === "number" ? clicked.y : 0,
    index: switched.index,
    url: switched.url,
  };
}
