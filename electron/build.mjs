import { build } from "esbuild";
import { cp, mkdir, rm } from "fs/promises";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const outdir = join(here, "dist");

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

// 宿主 UI 由 Vite 构建产物 frontend/dist 在运行时经 bt-ui://app 提供（不再打包静态页）。

// 窗口图标（Linux BrowserWindow 需显式 icon；随 asar 一起分发）。
await cp(join(here, "..", "build", "icon.png"), join(outdir, "icon.png"));

console.log(`electron build complete: ${outdir}`);
