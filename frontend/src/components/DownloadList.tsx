// 面板下载列表：按目录分组（可折叠）、进度条、取消/打开文件夹/删除。
import { Trash2 } from "lucide-react";
import type { DownloadGroupView, DownloadItemView, DownloadsSnapshot } from "../hooks/useDownloads.ts";
import { DOWNLOAD_STATE_LABEL, dirTail, downloadSizeLabel, hostOf } from "../lib/download-format.ts";

export interface DownloadListProps {
  snapshot: DownloadsSnapshot | null;
  total: number;
  expandedDirs: ReadonlySet<string>;
  busyIds: ReadonlySet<string>;
  onToggleGroup: (dir: string) => void;
  onCancel: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenDir: (dir: string) => void;
}

interface DownloadRowProps {
  item: DownloadItemView;
  dir: string;
  busy: boolean;
  onCancel: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenDir: (dir: string) => void;
}

/** 进度条样式类：未知总量为不确定态；完成/失败着色。 */
function barClassName(item: DownloadItemView): string {
  if (item.state === "progress" && item.totalBytes <= 0) return "dl-bar indeterminate";
  if (item.state === "completed") return "dl-bar done";
  if (item.state === "failed") return "dl-bar failed";
  return "dl-bar";
}

/** 进度百分比（未知总量/非完成状态按 0）。 */
function progressPercent(item: DownloadItemView): number {
  if (item.totalBytes > 0) return Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100));
  return item.state === "completed" ? 100 : 0;
}

function DownloadRow({ item, dir, busy, onCancel, onDelete, onOpenDir }: DownloadRowProps) {
  const inProgress = item.state === "progress";
  const indeterminate = inProgress && item.totalBytes <= 0;
  const deleteTitle = inProgress ? "正在下载，请先取消再删除" : `删除记录与文件：${item.filename}`;
  return (
    <div className="dl-row">
      <div className="dl-row-top">
        <span className="dl-name" title={item.path}>
          {item.filename}
        </span>
        <span className="dl-size">{downloadSizeLabel(item)}</span>
      </div>
      <div className={barClassName(item)}>
        <div
          className="dl-bar-fill"
          style={indeterminate ? undefined : { width: `${progressPercent(item)}%` }}
        />
      </div>
      <div className="dl-meta">
        <span className={"dl-state" + (item.state === "failed" ? " failed" : "")}>
          {DOWNLOAD_STATE_LABEL[item.state] || item.state}
        </span>
        <span className="dl-host" title={item.state === "failed" && item.error ? item.error : undefined}>
          {hostOf(item.url)}
        </span>
      </div>
      <div className="dl-actions">
        {inProgress ? (
          <button type="button" disabled={busy} onClick={() => onCancel(item.id)}>
            取消
          </button>
        ) : null}
        <button type="button" onClick={() => onOpenDir(dir)}>
          打开文件夹
        </button>
        <button
          type="button"
          className="dl-del"
          disabled={inProgress || busy}
          title={deleteTitle}
          aria-label={deleteTitle}
          onClick={() => onDelete(item.id)}
        >
          <Trash2 aria-hidden="true" />
          <span className="dl-del-label">删除</span>
        </button>
      </div>
    </div>
  );
}

interface DownloadGroupProps {
  group: DownloadGroupView;
  open: boolean;
  busyIds: ReadonlySet<string>;
  onToggle: (dir: string) => void;
  onCancel: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenDir: (dir: string) => void;
}

/** 单个目录组（点击组标题展开/收起）。 */
function DownloadGroup({ group, open, busyIds, onToggle, onCancel, onDelete, onOpenDir }: DownloadGroupProps) {
  const items = Array.isArray(group.items) ? group.items : [];
  return (
    <div className={"dl-group" + (open ? " open" : "")}>
      <button type="button" className="dl-group-head" title={group.dir} onClick={() => onToggle(group.dir)}>
        <span className="dl-caret">▶</span>
        <span className="dl-dir">{dirTail(group.dir)}</span>
        <span className="dl-num">{items.length}</span>
      </button>
      <div className="dl-group-body" hidden={!open}>
        {items.map((item) => (
          <DownloadRow
            key={item.id}
            item={item}
            dir={group.dir}
            busy={busyIds.has(item.id)}
            onCancel={onCancel}
            onDelete={onDelete}
            onOpenDir={onOpenDir}
          />
        ))}
      </div>
    </div>
  );
}

export function DownloadList(props: DownloadListProps) {
  const groups = props.snapshot?.groups ?? [];
  return (
    <>
      <div className="dl-head">
        <span className="dl-title">下载</span>
        <span id="dl-count" className="dl-count">
          {props.total}
        </span>
      </div>
      <div id="dl-list" className="dl-list">
        {groups.length === 0 ? (
          <div className="dl-empty">暂无下载</div>
        ) : (
          groups.map((group) => (
            <DownloadGroup
              key={group.dir}
              group={group}
              open={props.expandedDirs.has(group.dir)}
              busyIds={props.busyIds}
              onToggle={props.onToggleGroup}
              onCancel={props.onCancel}
              onDelete={props.onDelete}
              onOpenDir={props.onOpenDir}
            />
          ))
        )}
      </div>
    </>
  );
}
