// 下载列表的展示格式化：状态文案 / 目录尾段 / 来源主机 / 字节大小。
export const DOWNLOAD_STATE_LABEL: Record<string, string> = {
  progress: "下载中",
  completed: "已完成",
  failed: "失败",
  canceled: "已取消",
};

/** 目录尾段（组标题）；根路径保底显示原串。 */
export function dirTail(dir: string): string {
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || dir;
}

/** 来源主机（解析失败时留空，不显示原始 URL）。 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/** 字节数 → 可读大小。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 大小列：已收 / 总量（总量未知时只显示已收）。 */
export function downloadSizeLabel(item: { receivedBytes: number; totalBytes: number }): string {
  const received = formatBytes(item.receivedBytes);
  if (item.totalBytes > 0) return `${received} / ${formatBytes(item.totalBytes)}`;
  return received;
}
