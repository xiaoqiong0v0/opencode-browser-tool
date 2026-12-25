// bt-ui://app 资源解析单测（electron/ui/ui-asset-path.ts）
// 契约：index.html 路由 + assets 仅扩展名白名单且 containment 在 frontend/dist 内；拒绝穿越。
import assert from "node:assert/strict";
import { resolve, sep } from "node:path";
import test from "node:test";

import { resolveUiAsset } from "../../electron/ui/ui-asset-path.ts";

const ROOT = resolve("/tmp/bt-frontend-dist");

test("resolveUiAsset: / 与 /index.html → frontend/dist/index.html", () => {
  for (const pathname of ["/", "", "/index.html"]) {
    const asset = resolveUiAsset(ROOT, pathname);
    assert.ok(asset);
    assert.equal(asset.path, resolve(ROOT, "index.html"));
    assert.match(asset.mime, /text\/html/);
  }
});

test("resolveUiAsset: assets 白名单扩展名返回正确 MIME 路径", () => {
  const js = resolveUiAsset(ROOT, "/assets/index-abc.js");
  assert.ok(js);
  assert.equal(js.path, resolve(ROOT, "assets", "index-abc.js"));
  assert.match(js.mime, /javascript/);
  const css = resolveUiAsset(ROOT, "/assets/index-abc.css");
  assert.ok(css);
  assert.match(css.mime, /text\/css/);
});

test("resolveUiAsset: 拒绝路径穿越与编码变体", () => {
  for (const pathname of [
    "/assets/../index.html",
    "/assets/%2e%2e/index.html",
    "/assets/../../secret.js",
    "/assets/sub/../../secret.js",
    "/assets/..%2fsecret.js",
    "/assets/%2e%2e%2fsecret.js",
    "/assets/./index.js",
    "/assets//index.js",
    "/assets/secret.txt",
    "/assets/secret.json",
    "/assets/secret.js.map",
    "/assets/%00index.js",
    "/assets/..\\secret.js",
    "/assets/index.js%00.png",
  ]) {
    assert.equal(resolveUiAsset(ROOT, pathname), null, `must reject ${pathname}`);
  }
});

test("resolveUiAsset: 只服务 assets 下文件，不暴露 dist 根与任意路径", () => {
  for (const pathname of ["/package.json", "/../package.json", "/vite.config.ts", "/assets", "/assets/"]) {
    assert.equal(resolveUiAsset(ROOT, pathname), null, `must reject ${pathname}`);
  }
});

test("resolveUiAsset: 解析结果始终位于 frontend/dist 内", () => {
  const prefix = ROOT.endsWith(sep) ? ROOT : `${ROOT}${sep}`;
  for (const pathname of ["/", "/assets/index-abc.js", "/assets/index-abc.css", "/assets/logo.svg"]) {
    const asset = resolveUiAsset(ROOT, pathname);
    assert.ok(asset);
    assert.ok(asset.path.startsWith(prefix), `${pathname} -> ${asset.path}`);
  }
});
