#!/usr/bin/env node
import { build } from "esbuild";
import { mkdir, readdir, rm } from "fs/promises";
import { dirname, join } from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const opsDir = join(root, "electron", "ops");
const outDir = join(root, ".tmp", "ops-tests");

const noElectron = {
  name: "no-electron",
  setup(buildApi) {
    buildApi.onResolve({ filter: /^electron$/ }, () => ({
      errors: [{ text: "Ops tests must not import electron" }],
    }));
  },
};

const entries = (await readdir(opsDir))
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => join(opsDir, name));

if (entries.length === 0) {
  console.error("no ops test entries found");
  process.exit(1);
}

await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const outputs = [];
for (const entry of entries) {
  const outfile = join(outDir, `${entry.split(/[\\/]/).pop().replace(/\.ts$/, ".mjs")}`);
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    sourcemap: false,
    logLevel: "warning",
    plugins: [noElectron],
  });
  outputs.push(outfile);
}

const result = spawnSync(process.execPath, ["--test", ...outputs], {
  stdio: "inherit",
  cwd: root,
});
process.exit(result.status ?? 1);
