// 2.0 版本旁文件单测：旧旁文件迁移（无 runtime）、runtime 不匹配重下、字段齐全
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeZip, sha256, startReleaseServer, withTempHome } from "./fixtures/zip-server.mjs";

const VERSION = "9.9.9";
let seq = 0;

function freshBinary() {
  seq += 1;
  return import(`../../dist/binary.js?case=sidecar-${seq}`);
}

function tripleDir(home, triple) {
  return join(home, ".opencode", "plugins-data", "opencode-browser-tool", triple);
}

function runtimeZip(executableName) {
  return makeZip([
    { name: executableName, data: "payload", mode: 0o755 },
    { name: "resources/app.asar", data: "fake-asar" },
  ]);
}

test("旧旁文件迁移：无 runtime 视为不匹配 → 重下并保留未知字段", async () => {
  await withTempHome(async (home) => {
    const bin = await freshBinary();
    const info = bin.platformInfo();
    const zip = runtimeZip(info.executableName);
    const server = await startReleaseServer({ version: VERSION, assetName: info.assetName, zip });
    process.env.BT_SHELL_VERSION = VERSION;
    process.env.BT_SHELL_DOWNLOAD_BASE = server.baseUrl;
    try {
      // 旧 Tauri 布局：`<triple>/bt-shell[.exe]` + `<triple>/bt-shell.version.json`（旁文件缺 runtime）
      const legacyDir = tripleDir(home, info.triple);
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, info.executableName), "old-tauri-payload");
      writeFileSync(
        join(legacyDir, "bt-shell.version.json"),
        JSON.stringify({
          tag: `v${VERSION}`,
          pluginVersion: "1.0.0",
          asset: info.assetName,
          sha256: sha256(zip),
          size: zip.length,
          downloadedAt: "2020-01-01T00:00:00.000Z",
          sourceUrl: `${server.baseUrl}/v${VERSION}/${info.assetName}`,
          legacyNote: "keep-me",
        }),
      );

      const status = await bin.ensureBinary(30_000);
      assert.equal(status.state, "ready", status.reason);
      assert.equal(server.counts.zip, 1, "缺 runtime 视为不匹配，必须重新下载");

      const sidecar = JSON.parse(readFileSync(bin.cachedSidecarPath(), "utf-8"));
      assert.equal(sidecar.runtime, "electron");
      assert.equal(sidecar.archive, info.assetName);
      assert.equal(sidecar.executable, info.executableName);
      assert.equal(sidecar.legacyNote, "keep-me", "旧旁文件未知字段保留");
      assert.equal(sidecar.executableSize, Buffer.byteLength("payload"), "记录解压后可执行文件字节数");
      assert.equal(existsSync(bin.cachedBinaryPath()), true);
    } finally {
      await server.close();
    }
  });
});

test("旁文件语义：sha256 指压缩包、size 为压缩包字节数、tag 随 BT_SHELL_VERSION", async () => {
  await withTempHome(async () => {
    const bin = await freshBinary();
    const info = bin.platformInfo();
    const zip = runtimeZip(info.executableName);
    const server = await startReleaseServer({ version: VERSION, assetName: info.assetName, zip });
    process.env.BT_SHELL_VERSION = VERSION;
    process.env.BT_SHELL_DOWNLOAD_BASE = server.baseUrl;
    try {
      const status = await bin.ensureBinary(30_000);
      assert.equal(status.state, "ready", status.reason);
      const sidecar = JSON.parse(readFileSync(bin.cachedSidecarPath(), "utf-8"));
      assert.equal(sidecar.sha256, sha256(zip), "sha256 是压缩包而非解压后文件");
      assert.equal(sidecar.size, zip.length, "size 是压缩包字节数");
      assert.equal(sidecar.asset, info.assetName);
      assert.equal(sidecar.archive, info.assetName);
      assert.equal(sidecar.pluginVersion, bin.pluginVersion());
      assert.equal(sidecar.tag, `v${VERSION}`);
      assert.match(String(sidecar.downloadedAt), /^\d{4}-\d{2}-\d{2}T/);
    } finally {
      await server.close();
    }
  });
});
