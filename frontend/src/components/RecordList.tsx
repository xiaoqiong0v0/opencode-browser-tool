// 面板记录列表：计数 + 清空（二次确认）+ 记录卡片（单条删除 / 缩略图）+ 发送。
import { Send } from "lucide-react";
import type { AnnotationRecord } from "../lib/types.ts";

export interface RecordListProps {
  records: AnnotationRecord[];
  confirming: boolean;
  clearDisabled: boolean;
  onClear: () => void;
  onDelete: (index: number) => void;
  onSend: () => void;
}

/** 截图 base64 转可显示 data URL（裸 base64 需补前缀）。 */
function toDataUrl(base64: string): string {
  return base64.startsWith("data:") ? base64 : `data:image/png;base64,${base64}`;
}

interface RecordRowProps {
  record: AnnotationRecord;
  onDelete: (index: number) => void;
}

function RecordRow({ record, onDelete }: RecordRowProps) {
  const isShot = record.type === "screenshot";
  return (
    <div className="rec" data-index={String(record.index)}>
      <div className="rec-head">
        <span className={`rec-tag ${record.type}`}>{isShot ? "截图" : "批注"}</span>
        <span className="rec-title">
          {isShot ? `#${record.index} 区域截图` : `#${record.index} ${record.selector}`}
        </span>
        <button
          type="button"
          className="rec-del"
          title="删除该记录"
          aria-label="删除该记录"
          onClick={() => onDelete(record.index)}
        >
          ×
        </button>
      </div>
      {record.url ? <div className="rec-url">{record.url}</div> : null}
      {record.note ? <div className="rec-note">{record.note}</div> : null}
      {isShot && record.image ? (
        <img className="rec-thumb" src={toDataUrl(record.image)} alt="screenshot" />
      ) : null}
    </div>
  );
}

export function RecordList(props: RecordListProps) {
  const { records, confirming, clearDisabled } = props;
  return (
    <>
      <div className="rec-bar">
        <span id="records-count" className="panel-count">
          {records.length}
        </span>
        <button
          id="btn-clear-records"
          type="button"
          className={"rec-clear" + (confirming ? " confirming" : "")}
          title="清空全部未发送记录"
          aria-label="清空全部未发送记录"
          disabled={clearDisabled}
          onClick={props.onClear}
        >
          {confirming ? "确认清空？" : "清空"}
        </button>
      </div>
      <div id="records">
        {records.length === 0 ? (
          <div className="empty">（无记录）</div>
        ) : (
          records.map((record) => (
            <RecordRow key={record.index} record={record} onDelete={props.onDelete} />
          ))
        )}
      </div>
      <button id="btn-send" onClick={props.onSend}>
        <Send />
        发送
      </button>
    </>
  );
}
