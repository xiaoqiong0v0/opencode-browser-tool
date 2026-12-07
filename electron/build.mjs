import { build } from "esbuild";
import { cp, mkdir, rm } from "fs/promises";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const outdir = join(here, "dist");
const staticSource = join(here, "ui", "static");

const common = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
  sourcemap: false,
  logLevel: "info",
};

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

await build({
  ...common,
  entryPoints: [join(here, "main.ts")],
  outfile: join(outdir, "main.cjs"),
});

await build({
  ...common,
  entryPoints: [join(here, "ui", "preload-panel.ts")],
  outfile: join(outdir, "preload-panel.cjs"),
});

await build({
  ...common,
  entryPoints: [join(here, "ui", "preload-overlay.ts")],
  outfile: join(outdir, "preload-overlay.cjs"),
});

await cp(staticSource, join(outdir, "static"), { recursive: true });

// 宿主面板 UI：渲染进程脚本，单独打包成浏览器 IIFE（不走 node 平台）。
await build({
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2020",
  sourcemap: false,
  logLevel: "info",
  entryPoints: [join(here, "ui", "panel-ui.ts")],
  outfile: join(outdir, "static", "panel-ui.js"),
});

console.log(`electron build complete: ${outdir}`);
