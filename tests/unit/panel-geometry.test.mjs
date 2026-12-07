// 宿主坐标 ↔ 页面坐标换算单测（electron/ui/panel-geometry.ts）
// 契约：宿主鼠标坐标减去 #guest 偏移才是页面坐标；页面矩形加回同一偏移才是宿主 fixed 坐标。
import test from "node:test";
import assert from "node:assert/strict";
import { hostPointToPage, pagePointToHost, pageRectToHost } from "../../electron/ui/panel-geometry.ts";

const OFFSET = { left: 0, top: 72 };

test("hostPointToPage: 减去 guest 偏移（工具栏 72px 不参与页面坐标）", () => {
  assert.deepEqual(hostPointToPage({ x: 120, y: 80 }, OFFSET), { x: 120, y: 8 });
});

test("pagePointToHost: 与 hostPointToPage 互逆", () => {
  const page = hostPointToPage({ x: 300, y: 200 }, OFFSET);
  assert.deepEqual(pagePointToHost(page, OFFSET), { x: 300, y: 200 });
});

test("pageRectToHost: 矩形加回偏移、宽高不变（点击位置与高亮框一致）", () => {
  // 页面里 #target 位于 (40,40) 200x100；宿主上应画在 y=40+72 处。
  const box = pageRectToHost([40, 40, 200, 100], OFFSET);
  assert.deepEqual(box, { left: 40, top: 112, width: 200, height: 100 });
  // 点击页面坐标 (80,80) 对应宿主 (80,152)，落在高亮框内。
  const host = pagePointToHost({ x: 80, y: 80 }, OFFSET);
  assert.ok(host.x >= box.left && host.x <= box.left + box.width, "click x inside highlight");
  assert.ok(host.y >= box.top && host.y <= box.top + box.height, "click y inside highlight");
});

test("pageRectToHost: 非零 left 偏移同样生效（面板/布局变化不写死）", () => {
  const box = pageRectToHost([10, 20, 30, 40], { left: 12, top: 64 });
  assert.deepEqual(box, { left: 22, top: 84, width: 30, height: 40 });
});
