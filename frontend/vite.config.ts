import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * 运行时 CSP：仅在构建产物里注入（dev 下 Vite 的 HMR 需要内联脚本/ws 连接）。
 * 口径与旧 panel.html 一致：只允许自源脚本、内联样式、data: 图片与本地 transport。
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' bt-ui: http://127.0.0.1:*",
  "frame-src http: https: about: data: blob:",
].join("; ");

/** 构建时向 index.html 的 <head> 注入 CSP meta。 */
function cspPlugin(): Plugin {
  return {
    name: "bt-inject-csp",
    apply: "build",
    transformIndexHtml(html) {
      const meta = `<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}" />`;
      return html.replace("<head>", `<head>\n    ${meta}`);
    },
  };
}

export default defineConfig({
  // 宿主经 bt-ui://app/ 提供 index.html；相对 base 让资源解析为 bt-ui://app/assets/*
  base: "./",
  plugins: [react(), cspPlugin()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome120",
  },
});
