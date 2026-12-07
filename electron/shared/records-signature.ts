/**
 * 面板记录集签名（主进程与宿主 preload 共用）。
 *
 * 用途：判断「面板状态是否需要重推」。覆盖层 move 事件 80ms 一次，若无条件推送，
 * 宿主页会反复拉带整屏 base64 的全量面板状态。
 *
 * 签名覆盖 index/type/note/sent 与图片内容哈希：
 * - 只看图片长度不够 —— 不同截图（同为 PNG）base64 长度可能完全相同，
 *   「只换图、备注不变」的 shot-save 会被误判为无变化（E2E 已实测踩到）。
 * - 用 FNV-1a 32 位哈希，避免把整段 base64 拼进签名串。
 */
export interface RecordSignatureFields {
  index?: unknown;
  type?: unknown;
  note?: unknown;
  sent?: unknown;
  image?: unknown;
}

/** FNV-1a 32 位哈希（确定性、无依赖；只用于变更检测，不用于安全）。 */
export function fnv1a32(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    // >>> 0 保持无符号；乘 16777619 用移位分解避免浮点误差。
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash.toString(16);
}

export function recordsSignature(records: ReadonlyArray<unknown>): string {
  return records
    .map((item) => {
      const raw = item as RecordSignatureFields;
      const image = typeof raw.image === "string" ? `${raw.image.length}:${fnv1a32(raw.image)}` : "0";
      return `${String(raw.index)}:${String(raw.type)}:${String(raw.note)}:${raw.sent === true}:${image}`;
    })
    .join("|");
}
