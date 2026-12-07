import {
  type GuestOffset,
  type HostPoint,
  type HostRect,
  type PageRect,
} from "./panel-geometry.js";

/**
 * 宿主页截图选区（最小可用实现）：
 * 截图模式下在宿主覆盖层上框选 → 交给 Ops 按页面坐标裁剪 → 弹预览 →
 * 填说明保存（写回记录）或取消。
 *
 * 坐标换算统一走 `panel-geometry`：宿主选区减去 `#guest` 偏移才是页面坐标，
 * 预览图是 Ops 按该页面矩形截取的裁剪图，因此与选区严格对应。
 */

export interface HostShotDeps {
  request(path: string, body?: unknown): Promise<unknown>;
  notify(message: string, type: string): void;
  guestOffset(): GuestOffset;
}

export interface HostShotController {
  setActive(active: boolean): void;
  isActive(): boolean;
}

const MIN_SELECT_PX = 5;
const BOX_ID = "bt-shot-select";
const PREVIEW_ID = "bt-shot-preview";

interface ShotRecord {
  index: number;
  image?: string;
}

function hostRectOf(start: HostPoint, end: HostPoint): HostRect {
  return {
    left: Math.min(start.x, end.x),
    top: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
}

/** 创建宿主截图控制器；监听器只注册一次，非激活时全部短路。 */
export function createHostShot(deps: HostShotDeps): HostShotController {
  let active = false;
  let start: HostPoint | null = null;
  let busy = false;

  function ensureBox(): HTMLDivElement {
    const existing = document.getElementById(BOX_ID) as HTMLDivElement | null;
    if (existing) return existing;
    const node = document.createElement("div");
    node.id = BOX_ID;
    node.style.cssText = [
      "position:fixed",
      "z-index:42",
      "pointer-events:none",
      "border:2px dashed #1a73e8",
      "background:rgba(26,115,232,0.14)",
      "border-radius:2px",
      "display:none",
    ].join(";");
    document.body.appendChild(node);
    return node;
  }

  function drawBox(rect: HostRect | null): void {
    const node = ensureBox();
    if (!rect) {
      node.style.display = "none";
      return;
    }
    node.style.left = `${rect.left}px`;
    node.style.top = `${rect.top}px`;
    node.style.width = `${rect.width}px`;
    node.style.height = `${rect.height}px`;
    node.style.display = "block";
  }

  function previewVisible(): boolean {
    return document.getElementById(PREVIEW_ID) !== null;
  }

  function hidePreview(): void {
    document.getElementById(PREVIEW_ID)?.remove();
  }

  /** 预览面板：图片 + 说明输入 + 保存/取消（保存写回当前截图记录）。 */
  function showPreview(record: ShotRecord): void {
    hidePreview();
    const overlay = document.createElement("div");
    overlay.id = PREVIEW_ID;
    overlay.style.cssText = [
      "position:fixed",
      "inset:0",
      "z-index:50",
      "display:flex",
      "flex-direction:column",
      "align-items:center",
      "justify-content:center",
      "gap:10px",
      "padding:24px",
      "box-sizing:border-box",
      "background:rgba(0,0,0,0.6)",
    ].join(";");

    const image = document.createElement("img");
    image.alt = "screenshot preview";
    image.style.cssText = "max-width:88vw;max-height:72vh;border-radius:6px;background:#fff;";
    if (record.image) {
      image.src = record.image.startsWith("data:") ? record.image : `data:image/png;base64,${record.image}`;
    }

    const note = document.createElement("textarea");
    note.placeholder = "截图说明（可选）";
    note.style.cssText =
      "width:min(520px,88vw);height:56px;border-radius:6px;border:0;padding:8px;font:13px system-ui;resize:vertical;";

    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;gap:10px;";
    const save = document.createElement("button");
    save.type = "button";
    save.textContent = "保存";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "取消";
    for (const button of [save, cancel]) {
      button.style.cssText = "padding:6px 18px;border-radius:6px;border:0;cursor:pointer;font:13px system-ui;";
    }
    save.style.background = "#1a73e8";
    save.style.color = "#fff";

    save.addEventListener("click", () => {
      if (busy) return;
      busy = true;
      void deps
        .request("/api/overlay/notify", { type: "shot-save", index: record.index, note: note.value })
        .then(() => {
          hidePreview();
          deps.notify(`已保存截图 #${record.index}`, "ok");
        })
        .catch((error) => deps.notify(String(error), "err"))
        .finally(() => {
          busy = false;
        });
    });
    cancel.addEventListener("click", () => {
      hidePreview();
      void deps.request("/api/overlay/notify", { type: "shot-cancel" }).catch(() => {});
    });

    actions.append(save, cancel);
    overlay.append(image, note, actions);
    document.body.appendChild(overlay);
  }

  /** 把宿主选区换算成页面坐标并请求裁剪截图。 */
  async function capture(selection: HostRect): Promise<void> {
    const offset = deps.guestOffset();
    const guest = document.getElementById("guest")?.getBoundingClientRect();
    const left = Math.max(selection.left, guest?.left ?? offset.left);
    const top = Math.max(selection.top, guest?.top ?? offset.top);
    const right = Math.min(selection.left + selection.width, (guest?.right ?? Infinity));
    const bottom = Math.min(selection.top + selection.height, (guest?.bottom ?? Infinity));
    const rect: PageRect = [
      Math.round(left - offset.left),
      Math.round(top - offset.top),
      Math.round(Math.max(0, right - left)),
      Math.round(Math.max(0, bottom - top)),
    ];
    try {
      const data = (await deps.request("/api/overlay/notify", {
        type: "shot-select",
        x: rect[0],
        y: rect[1],
        w: rect[2],
        h: rect[3],
      })) as { record?: ShotRecord } | null;
      const record = data?.record;
      if (record && Number.isInteger(record.index)) showPreview(record);
      else deps.notify("截图失败：没有返回记录", "err");
    } catch (error) {
      deps.notify(String(error), "err");
    }
  }

  /** 点击（未拖动）按整个 guest 区域截图，避免无选区时没有反馈。 */
  function fullGuestRect(): HostRect {
    const rect = document.getElementById("guest")?.getBoundingClientRect();
    if (!rect) return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
  }

  window.addEventListener("mousedown", (event) => {
    if (!active || previewVisible() || busy) return;
    start = { x: event.clientX, y: event.clientY };
    event.preventDefault();
  });

  window.addEventListener("mousemove", (event) => {
    if (!active || !start) return;
    drawBox(hostRectOf(start, { x: event.clientX, y: event.clientY }));
  });

  window.addEventListener("mouseup", (event) => {
    if (!active || !start) return;
    const selection = hostRectOf(start, { x: event.clientX, y: event.clientY });
    start = null;
    drawBox(null);
    if (selection.width < MIN_SELECT_PX || selection.height < MIN_SELECT_PX) {
      void capture(fullGuestRect());
      return;
    }
    void capture(selection);
  });

  return {
    setActive(next: boolean): void {
      active = next;
      if (!active) {
        start = null;
        drawBox(null);
        hidePreview();
      }
    },
    isActive(): boolean {
      return active;
    },
  };
}

