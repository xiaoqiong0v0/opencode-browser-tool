// 覆盖层 DOM：Canvas 高亮/选区 + 批注弹框 + 截图预览裁剪 + 遮罩。
// #bt-overlay 的 active 类 / aria-hidden / data-mode 由 preload 维护（React 不写这些属性）。
import { Check, Send, X } from "lucide-react";
import { useOverlay } from "../hooks/useOverlay.ts";

export function Overlay() {
  const overlay = useOverlay();
  const { noteActions, shotActions, cropHandlers } = overlay;
  return (
    <div id="bt-overlay" role="presentation">
      <canvas id="canvas" ref={overlay.canvasRef} />
      <div id="mask" ref={overlay.maskRef} />
      <div id="note-pop" ref={overlay.notePopRef}>
        <div className="box">
          <div className="box-title" id="note-pop-title" ref={overlay.notePopTitleRef}>
            添加批注
          </div>
          <textarea id="note-pop-input" ref={overlay.notePopInputRef} placeholder="批注内容..." />
          <div className="btns">
            <button id="note-pop-cancel" onClick={noteActions.cancel}>
              <X />
            </button>
            <button id="note-pop-ok" onClick={noteActions.ok}>
              <Check />
            </button>
            <button id="note-pop-send" title="保存并发送全部" onClick={noteActions.send}>
              <Send />
            </button>
          </div>
        </div>
      </div>
      <div id="shot-preview" ref={overlay.shotPreviewRef} onClick={shotActions.onBackdropClick}>
        <div className="preview-box">
          <div className="shot-viewport">
            <div className="shot-img-wrap" ref={overlay.cropWrapRef} {...cropHandlers}>
              <img id="shot-img" ref={overlay.shotImgRef} alt="screenshot" />
              <div id="crop-layer">
                <div id="crop-box" ref={overlay.cropBoxRef}>
                  <span className="crop-handle nw" />
                  <span className="crop-handle ne" />
                  <span className="crop-handle sw" />
                  <span className="crop-handle se" />
                </div>
              </div>
            </div>
          </div>
          <div className="shot-bar">
            <textarea id="shot-note" ref={overlay.shotNoteRef} placeholder="截图说明..." />
            <div className="shot-btns">
              <button id="shot-cancel" title="取消" onClick={shotActions.cancel}>
                <X />
              </button>
              <button id="shot-save" title="保存" onClick={shotActions.save}>
                <Check />
              </button>
              <button id="shot-send" title="发送全部" onClick={shotActions.send}>
                <Send />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
