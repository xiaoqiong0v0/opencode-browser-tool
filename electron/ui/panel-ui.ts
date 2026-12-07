/**
 * 宿主面板 UI：批注/截图记录列表 + 「清空」二次确认。
 *
 * 只经 preload 暴露的 `window.bt` 读写视图 API；渲染状态由主进程
 * `bt:panel-changed` 推送驱动（收到事件才拉一次），不做定时轮询。
 */

/** 面板状态里的记录快照（`/api/panel/state` 的 records 项）。 */
interface RecordView {
  index: number;
  type: "annotate" | "screenshot";
  url: string;
  selector: string;
  rect: [number, number, number, number];
  note: string;
  sent: boolean;
  hasImage: boolean;
  image?: string;
}

/** preload 注入的最小桥（与 frontend/src/bt-api.ts 同形状，只取面板用到的部分）。 */
interface PanelBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>;
}

/** 「清空」二次确认窗口：超时自动复位为初始文案。 */
const CLEAR_CONFIRM_MS = 3000;
const CLEAR_LABEL = "清空";
const CLEAR_CONFIRM_LABEL = "确认清空？";

function bridge(): PanelBridge {
  const bt = (window as unknown as { bt?: PanelBridge }).bt;
  if (!bt) throw new Error("window.bt is not available (BT_UI_BRIDGE_MISSING)");
  return bt;
}

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`panel element is missing: #${id}`);
  return node as T;
}

function toDataUrl(base64: string): string {
  return base64.startsWith("data:") ? base64 : `data:image/png;base64,${base64}`;
}

/** 记录列表 + 清空按钮的状态机。 */
class PanelView {
  private readonly list = element<HTMLDivElement>("records");
  private readonly empty = element<HTMLDivElement>("records-empty");
  private readonly count = element<HTMLSpanElement>("records-count");
  private readonly clearButton = element<HTMLButtonElement>("btn-clear-records");
  private records: RecordView[] = [];
  private confirmTimer = 0;
  private confirmAt = 0;

  constructor() {
    this.clearButton.addEventListener("click", () => void this.onClearClick());
  }

  /** 订阅主进程推送并拉一次初始记录。 */
  async init(): Promise<void> {
    const bt = bridge();
    // 事件契约与 frontend/src/bt-api.ts 一致：handler 收到 `{ payload }`。
    await bt.listen<RecordView[]>("records-changed", (event) => {
      const payload = event?.payload;
      this.records = Array.isArray(payload) ? payload : [];
      this.resetConfirm();
      this.render();
    });
    // 模式变化不直接渲染记录，但面板打开状态由 preload 同步，这里无需处理。
    await bt.listen<unknown>("annotate-state", () => undefined);
    try {
      this.records = await bt.invoke<RecordView[]>("panel_records");
    } catch (error) {
      // transport 可能晚于宿主页就绪：重试一次再放弃（只重试一次，避免死循环）。
      console.warn("[panel-ui] load records failed, retrying once:", error);
      await new Promise((resolve) => window.setTimeout(resolve, 300));
      try {
        this.records = await bt.invoke<RecordView[]>("panel_records");
      } catch (retryError) {
        console.warn("[panel-ui] load records retry failed:", retryError);
        this.records = [];
      }
    }
    this.render();
  }

  /** 「清空」点击：首次进入确认态，窗口内再次点击才真正执行。 */
  private async onClearClick(): Promise<void> {
    if (this.records.length === 0) return;
    if (!this.isConfirming()) {
      this.armConfirm();
      return;
    }
    this.resetConfirm();
    try {
      const removed = await bridge().invoke<number>("panel_clear_records");
      this.showMessage(removed > 0 ? `已清空 ${removed} 条记录` : "无记录可清空");
    } catch (error) {
      this.showMessage(String(error));
    }
  }

  private isConfirming(): boolean {
    if (!this.confirmAt) return false;
    if (Date.now() - this.confirmAt >= CLEAR_CONFIRM_MS) {
      this.resetConfirm();
      return false;
    }
    return true;
  }

  private armConfirm(): void {
    this.confirmAt = Date.now();
    this.clearButton.textContent = CLEAR_CONFIRM_LABEL;
    this.clearButton.classList.add("confirming");
    window.clearTimeout(this.confirmTimer);
    this.confirmTimer = window.setTimeout(() => this.resetConfirm(), CLEAR_CONFIRM_MS);
  }

  /** 复位为初始文案（幂等；确认态过期/记录变化/面板收起都走这里）。 */
  resetConfirm(): void {
    if (this.confirmTimer) window.clearTimeout(this.confirmTimer);
    this.confirmTimer = 0;
    this.confirmAt = 0;
    this.clearButton.textContent = CLEAR_LABEL;
    this.clearButton.classList.remove("confirming");
  }

  private showMessage(message: string): void {
    const toast = document.getElementById("bt-toast");
    if (!toast) return;
    toast.textContent = message;
    toast.setAttribute("data-type", "ok");
    toast.classList.add("show");
    window.setTimeout(() => toast.classList.remove("show"), 2000);
  }

  private render(): void {
    this.count.textContent = String(this.records.length);
    this.clearButton.disabled = this.records.length === 0;
    this.empty.hidden = this.records.length > 0;
    this.list.textContent = "";
    for (const record of this.records) this.list.appendChild(this.renderRow(record));
  }

  private renderRow(record: RecordView): HTMLElement {
    const row = document.createElement("div");
    row.className = "rec";
    row.setAttribute("data-index", String(record.index));

    const head = document.createElement("div");
    head.className = "rec-head";
    const tag = document.createElement("span");
    tag.className = `rec-tag ${record.type}`;
    tag.textContent = record.type === "screenshot" ? "截图" : "批注";
    const title = document.createElement("span");
    title.className = "rec-title";
    title.textContent =
      record.type === "screenshot" ? `#${record.index} 区域截图` : `#${record.index} ${record.selector}`;
    const del = document.createElement("button");
    del.type = "button";
    del.className = "rec-del";
    del.textContent = "×";
    del.title = "删除该记录";
    del.setAttribute("aria-label", "删除该记录");
    del.addEventListener("click", () => {
      void bridge()
        .invoke<boolean>("panel_delete_record", { index: record.index })
        .catch((error) => this.showMessage(String(error)));
    });
    head.append(tag, title, del);
    row.appendChild(head);

    if (record.note) {
      const note = document.createElement("div");
      note.className = "rec-note";
      note.textContent = record.note;
      row.appendChild(note);
    }
    if (record.type === "screenshot" && record.image) {
      const img = document.createElement("img");
      img.className = "rec-thumb";
      img.alt = "screenshot";
      img.src = toDataUrl(record.image);
      row.appendChild(img);
    }
    return row;
  }
}

const view = new PanelView();
void view.init();
