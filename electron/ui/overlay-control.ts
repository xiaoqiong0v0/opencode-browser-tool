/** 覆盖层 DOM 状态控制；preload 与宿主页共用，不涉及 CDP/命令语义。 */
export interface OverlayControl {
  show(): void;
  hide(): void;
  toggle(): void;
  isVisible(): boolean;
}

const OVERLAY_ID = "bt-overlay";
const ACTIVE_CLASS = "active";

function element(): HTMLElement | null {
  return document.getElementById(OVERLAY_ID);
}

function setVisible(visible: boolean): void {
  const node = element();
  if (!node) return;
  node.classList.toggle(ACTIVE_CLASS, visible);
  node.setAttribute("aria-hidden", visible ? "false" : "true");
}

/** 创建覆盖层控制；显示时 pointer-events:auto 拦截，隐藏时 none 穿透。 */
export function createOverlayControl(): OverlayControl {
  return {
    show(): void {
      setVisible(true);
    },
    hide(): void {
      setVisible(false);
    },
    toggle(): void {
      setVisible(!this.isVisible());
    },
    isVisible(): boolean {
      return element()?.classList.contains(ACTIVE_CLASS) === true;
    },
  };
}
