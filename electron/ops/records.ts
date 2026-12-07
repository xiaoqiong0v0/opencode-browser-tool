import type {
  AnnotationRecord,
  AnnotationRecordType,
  AnnotationRect,
} from "../shared/types.js";

/** 记录上限（超出丢最旧）：截图含 PNG base64，不裁剪会让内存无界增长。 */
export const MAX_RECORDS = 200;

/** 待发送队列上限（插件长期不 drain 时防止无界增长）。 */
export const SENT_QUEUE_MAX = 500;

/** 新记录输入；`index` 由记录仓单调分配，调用方不得自带。 */
export interface PushRecordInput {
  type: AnnotationRecordType;
  url: string;
  selector: string;
  rect: AnnotationRect;
  note: string;
  image?: string;
}

/** 列表/发送用的可序列化记录（`hasImage` 与 `sent` 始终存在）。 */
export interface WireAnnotationRecord {
  index: number;
  type: AnnotationRecordType;
  url: string;
  selector: string;
  rect: AnnotationRect;
  note: string;
  sent: boolean;
  hasImage: boolean;
  image?: string;
}

export interface ListRecordsOptions {
  /** true 时带上 PNG base64；列表类调用默认不带，避免整批大图。 */
  includeImages?: boolean;
}

export interface AnnotationRecordStore {
  /** 追加一条记录并按上限裁剪；返回实际记录与丢弃条数。 */
  push(input: PushRecordInput): { record: AnnotationRecord; dropped: number };
  /** 全量列表（默认不含图片 base64）。 */
  list(options?: ListRecordsOptions): WireAnnotationRecord[];
  /** 未发送列表（面板口径）；`includeImages` 默认 true 供缩略图渲染。 */
  unsent(options?: ListRecordsOptions): WireAnnotationRecord[];
  /** 更新备注（已发送记录也允许改，与 1.x `panel_set_note` 一致）。 */
  setNote(index: number, note: string): void;
  /** 写回截图图片（裁剪后的 base64）；只接受已存在的记录。 */
  setImage(index: number, image: string): void;
  /** 只删除未发送记录；已发送/不存在时给出明确错误。返回删除后的未发送列表。 */
  remove(index: number): WireAnnotationRecord[];
  /** 清空全部未发送记录（已发送保留）；返回删除条数。 */
  clear(): number;
  /** 发送全部未发送记录：只标记 `sent` 并追加待发送队列；返回本次条数。 */
  send(): { count: number; records: WireAnnotationRecord[] };
  /** 插件 drain：取走待发送队列（追加而非覆盖，按 index 去重）。 */
  consumeSent(): WireAnnotationRecord[];
  /** 仅测试/诊断：当前记录数。 */
  size(): number;
}

function toWire(record: AnnotationRecord, includeImages: boolean): WireAnnotationRecord {
  const wire: WireAnnotationRecord = {
    index: record.index,
    type: record.type,
    url: record.url,
    selector: record.selector,
    rect: record.rect,
    note: record.note,
    sent: record.sent,
    hasImage: record.image !== undefined,
  };
  if (includeImages && record.image !== undefined) wire.image = record.image;
  return wire;
}

function cloneWire(record: WireAnnotationRecord): WireAnnotationRecord {
  return { ...record, rect: [...record.rect] as AnnotationRect };
}

/**
 * 记录状态机（无 Driver、无 Electron 依赖，可按假 Driver 单测）。
 *
 * 并发口径：Node 单事件循环内同步修改；对外只返回快照（数组/对象拷贝），
 * 调用方在写完后自行发布，任何广播都不在“持锁”期间发生（2.0 无线程锁，靠同步块边界）。
 */
export function createAnnotationRecordStore(): AnnotationRecordStore {
  const records: AnnotationRecord[] = [];
  const sentQueue: WireAnnotationRecord[] = [];

  function nextIndex(): number {
    const last = records[records.length - 1];
    // 单调递增：按长度推算会在丢弃最旧记录后与队列里的旧 index 重号。
    return last ? last.index + 1 : 1;
  }

  function unsentRecords(options?: ListRecordsOptions): WireAnnotationRecord[] {
    const includeImages = options?.includeImages ?? true;
    return records.filter((record) => !record.sent).map((record) => toWire(record, includeImages));
  }

  return {
    push(input: PushRecordInput): { record: AnnotationRecord; dropped: number } {
      const record: AnnotationRecord = {
        index: nextIndex(),
        type: input.type,
        url: input.url,
        selector: input.selector,
        rect: [...input.rect] as AnnotationRect,
        note: input.note,
        sent: false,
      };
      if (input.image !== undefined) record.image = input.image;
      records.push(record);
      let dropped = 0;
      if (records.length > MAX_RECORDS) {
        dropped = records.length - MAX_RECORDS;
        records.splice(0, dropped);
      }
      return { record: { ...record, rect: [...record.rect] as AnnotationRect }, dropped };
    },

    list(options?: ListRecordsOptions): WireAnnotationRecord[] {
      const includeImages = options?.includeImages ?? false;
      return records.map((record) => toWire(record, includeImages));
    },

    unsent(options?: ListRecordsOptions): WireAnnotationRecord[] {
      return unsentRecords(options);
    },

    setNote(index: number, note: string): void {
      const record = records.find((item) => item.index === index);
      if (!record) throw new Error(`record #${index} not found`);
      record.note = note;
    },

    setImage(index: number, image: string): void {
      const record = records.find((item) => item.index === index);
      if (!record) throw new Error(`record #${index} not found`);
      if (record.type !== "screenshot") throw new Error(`record #${index} is not a screenshot`);
      record.image = image;
    },

    remove(index: number): WireAnnotationRecord[] {
      const position = records.findIndex((record) => record.index === index && !record.sent);
      if (position < 0) {
        if (records.some((record) => record.index === index)) {
          throw new Error(`record #${index} already sent`);
        }
        throw new Error(`record #${index} not found`);
      }
      records.splice(position, 1);
      return unsentRecords();
    },

    clear(): number {
      const before = records.length;
      for (let position = records.length - 1; position >= 0; position -= 1) {
        if (!records[position].sent) records.splice(position, 1);
      }
      return before - records.length;
    },

    send(): { count: number; records: WireAnnotationRecord[] } {
      const batch: WireAnnotationRecord[] = [];
      for (const record of records) {
        if (record.sent) continue;
        record.sent = true;
        batch.push(toWire(record, true));
      }
      // 追加而非覆盖：上一批未 drain 的记录不能被新一批冲掉；按 index 去重。
      for (const item of batch) {
        if (sentQueue.some((queued) => queued.index === item.index)) continue;
        sentQueue.push(cloneWire(item));
      }
      if (sentQueue.length > SENT_QUEUE_MAX) {
        sentQueue.splice(0, sentQueue.length - SENT_QUEUE_MAX);
      }
      return { count: batch.length, records: batch };
    },

    consumeSent(): WireAnnotationRecord[] {
      return sentQueue.splice(0, sentQueue.length);
    },

    size(): number {
      return records.length;
    },
  };
}
