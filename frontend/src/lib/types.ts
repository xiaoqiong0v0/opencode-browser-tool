// 覆盖层与面板数据类型（宿主页 React 与 preload 之间的绘制/记录数据）

/** 高亮矩形 */
export interface HighlightRect {
  x: number;
  y: number;
  w: number;
  h: number;
  color: number; // 0x00RRGGBB
}

/** 批注标记 */
export interface AnnotationMark {
  x: number;
  y: number;
  w: number;
  h: number;
  index: number;
  color: number;
}

/** 记录类型 */
export type RecordType = "annotate" | "screenshot";

/** 批注/截图记录(面板展示) */
export interface AnnotationRecord {
  index: number;
  /** annotate(批注) / screenshot(截图) */
  type: RecordType;
  url: string;
  selector: string;
  rect: { x: number; y: number; w: number; h: number };
  note: string;
  /** 截图记录:Png base64 data URL(仅截图类型) */
  image?: string;
}

