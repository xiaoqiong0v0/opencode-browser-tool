// 面板打开时的左侧半透明模态区：open 类与 aria-hidden 由 preload 直接维护（点击由 preload 委托关闭面板）。
export function Scrim() {
  return <div id="bt-scrim" />;
}
