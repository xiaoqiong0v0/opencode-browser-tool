import { contextBridge, ipcRenderer } from "electron";
import { createOverlayControl } from "./overlay-control.js";

type WindowAction = "minimize" | "maximize" | "unmaximize" | "close";

const overlay = createOverlayControl();

interface OverlaySelfTest {
  shownHit: boolean;
  hiddenHitGuest: boolean;
  shownPointerEvents: string;
  hiddenPointerEvents: string;
  shownVisible: boolean;
  hiddenVisible: boolean;
}

/** G4 自检：覆盖层显示时命中覆盖层，隐藏时命中页面 webview。 */
function selfTest(): OverlaySelfTest {
  const guest = document.getElementById("guest");
  const point = {
    x: Math.floor(window.innerWidth / 2),
    y: Math.floor(window.innerHeight / 2),
  };
  overlay.show();
  const overlayNode = document.getElementById("bt-overlay");
  const shownHit = overlayNode?.contains(document.elementFromPoint(point.x, point.y)) === true;
  const shownPointerEvents = overlayNode ? getComputedStyle(overlayNode).pointerEvents : "";
  const shownVisible = overlay.isVisible();
  overlay.hide();
  const hiddenHitGuest =
    guest !== null && (document.elementFromPoint(point.x, point.y) === guest ||
      guest.contains(document.elementFromPoint(point.x, point.y)));
  const hiddenPointerEvents = overlayNode ? getComputedStyle(overlayNode).pointerEvents : "";
  const hiddenVisible = overlay.isVisible();
  return { shownHit, hiddenHitGuest, shownPointerEvents, hiddenPointerEvents, shownVisible, hiddenVisible };
}

function windowControl(action: WindowAction): Promise<unknown> {
  return ipcRenderer.invoke("window:control", action);
}

contextBridge.exposeInMainWorld("btHost", {
  overlay,
  selfTest,
  window: {
    minimize: () => windowControl("minimize"),
    maximize: () => windowControl("maximize"),
    unmaximize: () => windowControl("unmaximize"),
    close: () => windowControl("close"),
  },
});
