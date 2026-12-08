#!/usr/bin/env node
/**
 * 55 条命令覆盖核对（2.0 P4）。
 *
 * 真源：
 * - Tool 层命令清单：`src/index.ts` 的 `COMMANDS`（键名，snake_case）。
 * - Ops 已实现清单：`electron/shared/types.ts` 的 `OPS_COMMANDS`（kebab-case；由
 *   `electron/ops/index.ts` 的 handlers 一一实现并消费）。
 *
 * 核对口径：
 * - 把每条 Tool 命令映射到它实际调用的 Ops 命令（`TOOL_TO_OPS`），再与 `OPS_COMMANDS` 求差集；
 *   未映射到 Ops 的命令必须显式登记在 `NON_OPS`（router / 视图 API / 插件本地）并注明原因。
 * - 如有仍标记为 `unsupported` 的命令，必须同时在 `docs/implementation.md` 里声明，
 *   否则本脚本判失败；当前白名单为空。
 *
 * 用法：node scripts/check-command-coverage.mjs
 * 退出码：差集非空 / 有未分类命令 / 不支持项未声明 → 1。
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

/** Tool 命令 → 它实际分发的 Ops 命令（kebab-case）。 */
const TOOL_TO_OPS = {
  navigate: "navigate",
  click: "click",
  fill: "fill",
  clear: "clear",
  select: "select",
  hover: "hover",
  drag: "drag",
  touch: "touch",
  tap: "tap",
  swipe: "swipe",
  press_key: "press-key",
  type: "type",
  upload_file: "upload-file",
  screenshot: "screenshot",
  evaluate: "evaluate",
  inject: "inject",
  get_visible_text: "visible-text",
  get_visible_html: "visible-html",
  console_logs: "console-logs",
  network_logs: "network-logs",
  downloads: "downloads",
  download_dir: "download-dir",
  go_back: "go-back",
  go_forward: "go-forward",
  resize: "resize",
  set_device: "set-device",
  devtools: "devtools",
  reload: "reload",
  show_notification: "show-notification",
  scroll: "scroll",
  wait_for_selector: "wait-for-selector",
  click_and_switch_tab: "click-switch-tab",
  iframe_click: "iframe-click",
  iframe_fill: "iframe-fill",
  list_tabs: "tabs",
  switch_tab: "tabs-switch",
  new_tab: "tabs-new",
  close_tab: "tabs-close",
  get_element_state: "element-state",
  scroll_to_element: "scroll-to-element",
  get_dropdown_options: "dropdown-options",
  custom_user_agent: "custom-user-agent",
  expect_response: "expect-response",
  assert_response: "assert-response",
  get_accessibility_tree: "accessibility",
  fake_audio: "fake-audio",
  fake_video: "fake-video",
};

/** 不走 Ops 的命令：router 直通 / 视图 API / 插件本地能力。 */
const NON_OPS = {
  open_window: { reason: "router", note: "/api/open_window 由主进程 router 直通（已开则聚焦，关闭后重建）" },
  close: { reason: "router", note: "/api/close 由主进程 router 直通（2.0 只关窗、不退进程）" },
  get_browser_status: { reason: "plugin", note: "纯探测插件注册表/二进制状态，不 spawn、不调 shell" },
  list_records: { reason: "view", note: "/api/annotate/records 视图 API（不转发任意命令）" },
  read_record_content: { reason: "view", note: "/api/annotate/records 视图 API（includeImages 取图）" },
  profile: { reason: "plugin", note: "插件侧 profile 目录管理（只影响后续新会话）" },
  exports: { reason: "plugin", note: "插件侧导出目录" },
  lookup: { reason: "plugin", note: "插件侧 CSV 查询（不经过 shell）" },
};

/** 从 `src/index.ts` 的 `COMMANDS` 对象提取顶层键（对象以行首 `};` 结束）。 */
function readToolCommands() {
  const source = readFileSync(join(root, "src", "index.ts"), "utf8");
  const start = source.indexOf("const COMMANDS: Record<string, CmdDef> = {");
  if (start < 0) throw new Error("未找到 src/index.ts 的 COMMANDS 定义");
  const end = source.indexOf("\n};", start);
  if (end < 0) throw new Error("未找到 COMMANDS 对象结束位置");
  const block = source.slice(start, end);
  const keys = [...block.matchAll(/^ {2}([a-z][a-z0-9_]*): \{/gm)].map((m) => m[1]);
  return [...new Set(keys)];
}

/** 从 `electron/shared/types.ts` 的 `OPS_COMMANDS` 提取已实现命令。 */
function readOpsCommands() {
  const source = readFileSync(join(root, "electron", "shared", "types.ts"), "utf8");
  const start = source.indexOf("export const OPS_COMMANDS = [");
  if (start < 0) throw new Error("未找到 electron/shared/types.ts 的 OPS_COMMANDS");
  const end = source.indexOf("] as const;", start);
  if (end < 0) throw new Error("未找到 OPS_COMMANDS 结束位置");
  const block = source.slice(start, end);
  return [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

/** 不支持项必须在 docs/implementation.md 明确声明。 */
function assertUnsupportedDocumented(unsupported) {
  const doc = readFileSync(join(root, "docs", "implementation.md"), "utf8");
  return [...unsupported].filter((name) => !doc.includes(name));
}

function main() {
  const toolCommands = readToolCommands();
  const opsCommands = readOpsCommands();
  const opsSet = new Set(opsCommands);

  const missingOps = [];
  const extraOps = new Set(opsCommands);
  const unclassified = [];
  const nonOps = [];

  for (const tool of toolCommands) {
    const target = TOOL_TO_OPS[tool];
    if (target) {
      extraOps.delete(target);
      if (!opsSet.has(target)) missingOps.push({ tool, target });
      continue;
    }
    const entry = NON_OPS[tool];
    if (!entry) {
      unclassified.push(tool);
      continue;
    }
    nonOps.push({ tool, ...entry });
  }

  const unsupported = nonOps.filter((item) => item.reason === "unsupported").map((item) => item.tool);
  const undocumented = assertUnsupportedDocumented(unsupported);
  // 每个被 Tool 引用的 Ops 命令都已从 extraOps 删除，剩余即「Ops 有、Tool 未用」。
  const extra = [...extraOps];

  console.log(`[command-coverage] Tool 命令: ${toolCommands.length}`);
  console.log(`[command-coverage] Ops 已实现: ${opsCommands.length}`);
  console.log(`[command-coverage] 映射到 Ops: ${toolCommands.length - nonOps.length - unclassified.length}`);
  console.log(`[command-coverage] 非 Ops（router/视图/插件）: ${nonOps.filter((n) => n.reason !== "unsupported").length}`);
  console.log(`[command-coverage] 不支持（白名单）: ${unsupported.length}${unsupported.length ? ` -> ${unsupported.join(", ")}` : ""}`);
  if (missingOps.length) {
    console.error(`[command-coverage] 未实现（Tool 有、Ops 无）: ${missingOps.map((m) => `${m.tool}->${m.target}`).join(", ")}`);
  }
  if (extra.length) {
    console.error(`[command-coverage] 多余（Ops 有、Tool 未用）: ${extra.join(", ")}`);
  }
  if (unclassified.length) {
    console.error(`[command-coverage] 未分类（既未映射 Ops 也未登记 NON_OPS）: ${unclassified.join(", ")}`);
  }
  if (undocumented.length) {
    console.error(`[command-coverage] 不支持项未在 docs/implementation.md 声明: ${undocumented.join(", ")}`);
  }

  const ok = missingOps.length === 0 && extra.length === 0 && unclassified.length === 0 && undocumented.length === 0;
  if (ok) {
    console.log("[command-coverage] 差集为空：全部 55 条命令均已覆盖（Ops 或显式非 Ops 白名单）");
    return;
  }
  console.error("[command-coverage] FAILED");
  process.exitCode = 1;
}

main();
