// 工具栏下载角标的纯逻辑:未读状态机/文案/脉冲判定,不碰 DOM 与 Tauri,便于单测
// 数据来源:`downloads-changed` 事件(开始/完成 → 置未读)、`downloads-view-state`(下载视图开关 → 打开即清未读)
// 注:相对导入带 `.ts` 扩展名 —— 本模块被 `node --test` 直接跑 TS 源(需显式扩展名才能解析)
import { parseDownloadsChanged, type DownloadStateName } from "./download-events.ts";

/** 角标数字上限:超过显示 `99+`(避免窄按钮被长数字撑开) */
export const BADGE_MAX_COUNT = 99;

/** 角标 `title` 前缀(下载:`下载：<文件名>`) */
const TITLE_PREFIX = "下载：";

/** `/api/downloads` 快照中角标需要的部分 */
interface DownloadsSnapshotLike {
  groups?: { items?: { id?: unknown; state?: unknown }[] }[];
}

/** 角标未读状态:纯不可变数据,便于单测 */
export interface DownloadBadgeState {
  /** 未读下载 id(开始/完成过、且用户还没打开下载视图) */
  readonly unreadIds: readonly string[];
  /** 下载视图是否打开(打开时新事件不累加未读) */
  readonly viewOpen: boolean;
}

/** 初始状态:无未读、下载视图关闭 */
export function createDownloadBadgeState(): DownloadBadgeState {
  return { unreadIds: [], viewOpen: false };
}

/** 哪些结束/进行状态算「新下载」需要置未读(仅开始/完成) */
function isUnreadActivity(state: DownloadStateName): boolean {
  return state === "progress" || state === "completed";
}

/**
 * 应用一条 `downloads-changed` 事件
 *
 * 下载视图关闭时,开始/完成事件把该下载 id 记为未读(同 id 去重);
 * 下载视图打开时新事件不累加未读;failed/canceled/非法 payload 忽略。
 *
 * @param state 当前状态
 * @param payload 事件 data
 * @returns 新状态(无变化时返回原对象)
 */
export function applyDownloadEvent(state: DownloadBadgeState, payload: unknown): DownloadBadgeState {
  const event = parseDownloadsChanged(payload);
  if (!event) return state;
  if (state.viewOpen) return state;
  if (!isUnreadActivity(event.state)) return state;
  if (state.unreadIds.includes(event.id)) return state;
  return { ...state, unreadIds: [...state.unreadIds, event.id] };
}

/**
 * 同步下载视图开关(由面板广播)
 *
 * 打开即清掉全部未读,并在打开期间抑制新未读累加;关闭后恢复累加。
 *
 * @param state 当前状态
 * @param open 下载视图是否打开
 * @returns 新状态(无变化时返回原对象)
 */
export function setDownloadViewOpen(state: DownloadBadgeState, open: boolean): DownloadBadgeState {
  if (open) {
    if (state.viewOpen && state.unreadIds.length === 0) return state;
    return { unreadIds: [], viewOpen: true };
  }
  if (!state.viewOpen) return state;
  return { ...state, viewOpen: false };
}

/**
 * 清掉全部未读(用户点工具栏下载按钮时立即生效)
 *
 * @param state 当前状态
 * @returns 新状态(无变化时返回原对象)
 */
export function clearDownloadUnread(state: DownloadBadgeState): DownloadBadgeState {
  if (state.unreadIds.length === 0) return state;
  return { ...state, unreadIds: [] };
}

/**
 * 用 `/api/downloads` 快照补齐未读:只把仍在进行中(`progress`)的下载计入未读
 *
 * 历史完成项不算新下载;下载视图打开时不补;缺失/非法结构容错忽略。
 *
 * @param state 当前状态
 * @param snapshot `/api/downloads` 响应里的 `data`
 * @returns 新状态(无变化时返回原对象)
 */
export function seedUnreadFromSnapshot(state: DownloadBadgeState, snapshot: unknown): DownloadBadgeState {
  if (state.viewOpen) return state;
  const groups = (snapshot as DownloadsSnapshotLike | null | undefined)?.groups;
  if (!Array.isArray(groups)) return state;
  const seen = new Set(state.unreadIds);
  let changed = false;
  for (const group of groups) {
    const items = group?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const id = typeof item?.id === "string" ? item.id : "";
      if (!id || item.state !== "progress" || seen.has(id)) continue;
      seen.add(id);
      changed = true;
    }
  }
  return changed ? { ...state, unreadIds: [...seen] } : state;
}

/**
 * 统计快照中「进行中」(`state === "progress"`)的下载条数
 *
 * 结构按 `/api/downloads` 的 `{ groups: [{ dir, items: [...] }] }` 读取;
 * 缺失/类型不符的字段一律忽略(容错,不抛错)。
 *
 * @param snapshot `/api/downloads` 响应里的 `data`
 * @returns 进行中条数(无数据时为 0)
 */
export function countInProgressDownloads(snapshot: unknown): number {
  const groups = (snapshot as DownloadsSnapshotLike | null | undefined)?.groups;
  if (!Array.isArray(groups)) return 0;
  let count = 0;
  for (const group of groups) {
    const items = group?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.state === "progress") count += 1;
    }
  }
  return count;
}

/**
 * 角标文案:0 条未读时返回空串(调用方据此隐藏角标),超过上限显示 `99+`
 *
 * @param count 未读下载条数
 * @returns 角标文本;`""` 表示不显示
 */
export function downloadsBadgeText(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  return count > BADGE_MAX_COUNT ? `${BADGE_MAX_COUNT}+` : String(Math.floor(count));
}

/**
 * 判断事件是否为「新下载开始」(应触发角标脉冲 + 更新 `title`)
 *
 * 只认合法 payload 且 `state === "progress"`(校验规则复用 `parseDownloadsChanged`)。
 *
 * @param payload `downloads-changed` 事件 data
 * @returns 新下载开始 → true
 */
export function isDownloadStart(payload: unknown): boolean {
  return parseDownloadsChanged(payload)?.state === "progress";
}

/**
 * 从事件提取按钮 `title` 文案(`下载：<filename>`)
 *
 * `filename` 缺失/空白时返回 null(调用方保持原标题不变)。
 *
 * @param payload `downloads-changed` 事件 data
 * @returns `下载：<filename>` 或 null
 */
export function downloadEventTitle(payload: unknown): string | null {
  const raw = payload as { filename?: unknown } | null | undefined;
  const name = typeof raw?.filename === "string" ? raw.filename.trim() : "";
  return name ? `${TITLE_PREFIX}${name}` : null;
}
