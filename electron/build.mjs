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

// 宿主壳静态页（panel.html）；真正的 UI 由 frontend/dist 在运行时经 bt-ui://app 提供。
await cp(staticSource, join(outdir, "static"), { recursive: true });

// 窗口图标（Linux BrowserWindow 需显式 icon；随 asar 一起分发）。
await cp(join(here, "..", "build", "icon.png"), join(outdir, "icon.png"));

console.log(`electron build complete: ${outdir}`);
