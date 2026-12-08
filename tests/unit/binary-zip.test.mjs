// 2.0 二进制分发单测：zip 下载 → SHA256SUMS 校验 → 解压 → 原子替换 → 幂等 → sha 不符删 .part
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeZip, sha256, startReleaseServer, withTempHome } from "./fixtures/zip-server.mjs";

const VERSION = "9.9.9";
let seq = 0;

/** 每次都拿一个新的模块实例（模块内有状态机/同进程 inflight，隔离各场景）。 */
function freshBinary() {
  seq += 1;
  return import(`../../dist/binary.js?case=${seq}`);
}

function pluginDataDir(home) {
  return join(home, ".opencode", "plugins-data", "opencode-browser-tool");
}

function tripleDir(home, triple) {
  return join(pluginDataDir(home), triple);
}

/** 造一个最小 Electron 便携包内容（可执行文件 + resources/app.asar）。 */
function runtimeZip(executableName, payload) {
  return makeZip([
    { name: executableName, data: payload, mode: 0o755 },
    { name: "resources/app.asar", data: "fake-asar" },
    { name: "locales/en-US.pak", data: "fake-locale" },
  ]);
}

test("下载→校验→解压→原子替换→幂等（同进程 + 新进程均不重下）", async () => {
  await withTempHome(async (home) => {
    const bin = await freshBinary();
    const info = bin.platformInfo();
    assert.ok(info, "当前平台应受支持");
    const zip = runtimeZip(info.executableName, "new-runtime");
    const server = await startReleaseServer({ version: VERSION, assetName: info.assetName, zip });
    process.env.BT_SHELL_VERSION = VERSION;
    process.env.BT_SHELL_DOWNLOAD_BASE = server.baseUrl;
    try {
      // 旧运行时目录（模拟已有安装）：替换后旧文件必须消失
      const installDir = join(tripleDir(home, info.triple), "electron");
      mkdirSync(installDir, { recursive: true });
      writeFileSync(join(installDir, "stale-marker.txt"), "old");
      writeFileSync(
        join(installDir, "bt-shell.version.json"),
        JSON.stringify({ runtime: "electron", tag: `v${VERSION}`, sha256: "deadbeef", extraField: "keep-me" }),
      );

      const status = await bin.ensureBinary(30_000);
      assert.equal(status.state, "ready", status.reason);
      assert.equal(readFileSync(bin.cachedBinaryPath(), "utf-8"), "new-runtime");
      assert.ok(existsSync(join(installDir, "resources", "app.asar")), "解压出 resources/app.asar");
      assert.ok(!existsSync(join(installDir, "stale-marker.txt")), "旧运行时目录已被替换");

      const sidecar = JSON.parse(readFileSync(bin.cachedSidecarPath(), "utf-8"));
      assert.equal(sidecar.runtime, "electron");
      assert.equal(sidecar.archive, info.assetName);
      assert.equal(sidecar.sha256, sha256(zip));
      assert.equal(sidecar.tag, `v${VERSION}`);
      assert.equal(sidecar.extraField, "keep-me", "替换目录前读出的旧旁文件未知字段保留");

      assert.ok(!existsSync(join(tripleDir(home, info.triple), "electron.zip.part")), "成功后不残留 .part");
      assert.ok(!existsSync(join(tripleDir(home, info.triple), "electron.lock")), "成功后释放锁");
      assert.equal(server.counts.zip, 1);

      // 同进程幂等
      const again = await bin.ensureBinary(5_000);
      assert.equal(again.state, "ready");
      assert.equal(server.counts.zip, 1, "同进程不重复下载");

      // 新模块实例（模拟插件重启）：旁文件完备 + exe 大小匹配 → 离线短路，不拉 SUMS / 不重下 zip
      const bin2 = await freshBinary();
      const restored = await bin2.ensureBinary(30_000);
      assert.equal(restored.state, "ready", restored.reason);
      assert.equal(server.counts.zip, 1, "已安装时跳过下载");
      assert.equal(server.counts.sums, 1, "已就绪不再拉 SHA256SUMS（离线可用）");

      // 真正离线（服务器关闭）也能 ready
      await server.close();
      const bin3 = await freshBinary();
      const offline = await bin3.ensureBinary(5_000);
      assert.equal(offline.state, "ready", offline.reason);
    } finally {
      await server.close();
    }
  });
});

test("sha256 不符：失败且删除 .part，不产生运行时目录", async () => {
  await withTempHome(async (home) => {
    const bin = await freshBinary();
    const info = bin.platformInfo();
    const zip = runtimeZip(info.executableName, "corrupt");
    const server = await startReleaseServer({
      version: VERSION,
      assetName: info.assetName,
      zip,
      sumsHash: "0".repeat(64),
    });
    process.env.BT_SHELL_VERSION = VERSION;
    process.env.BT_SHELL_DOWNLOAD_BASE = server.baseUrl;
    try {
      const status = await bin.ensureBinary(30_000);
      assert.equal(status.state, "failed");
      assert.match(status.reason ?? "", /sha256/);
      const dir = tripleDir(home, info.triple);
      assert.ok(!existsSync(join(dir, "electron.zip.part")), "校验失败后删除 .part");
      assert.ok(!existsSync(join(dir, "electron")), "失败不产生运行时目录");
      assert.equal(server.counts.zip, 1);
    } finally {
      await server.close();
    }
  });
});

test("可执行文件被截断：大小不符不得判 ready，会重新下载修复", async () => {
  await withTempHome(async () => {
    const bin = await freshBinary();
    const info = bin.platformInfo();
    const zip = runtimeZip(info.executableName, "runtime-payload");
    const server = await startReleaseServer({ version: VERSION, assetName: info.assetName, zip });
    process.env.BT_SHELL_VERSION = VERSION;
    process.env.BT_SHELL_DOWNLOAD_BASE = server.baseUrl;
    try {
      assert.equal((await bin.ensureBinary(30_000)).state, "ready");
      const sidecar = JSON.parse(readFileSync(bin.cachedSidecarPath(), "utf-8"));
      assert.equal(sidecar.executableSize, Buffer.byteLength("runtime-payload"));

      writeFileSync(bin.cachedBinaryPath(), "trunc");
      const bin2 = await freshBinary();
      const healed = await bin2.ensureBinary(30_000);
      assert.equal(healed.state, "ready", healed.reason);
      assert.equal(server.counts.zip, 2, "exe 大小不符 → 重新下载");
      assert.equal(readFileSync(bin2.cachedBinaryPath(), "utf-8"), "runtime-payload");
    } finally {
      await server.close();
    }
  });
});

test("旧旁文件字段保留 + runtime 不匹配触发重新下载", async () => {
  await withTempHome(async (home) => {
    const bin = await freshBinary();
    const info = bin.platformInfo();
    const zip = runtimeZip(info.executableName, "payload-v1");
    const server = await startReleaseServer({ version: VERSION, assetName: info.assetName, zip });
    process.env.BT_SHELL_VERSION = VERSION;
    process.env.BT_SHELL_DOWNLOAD_BASE = server.baseUrl;
    try {
      // 旧 Tauri 布局：`<triple>/bt-shell.version.json`（可执行文件不在新运行时目录）
      const legacyDir = tripleDir(home, info.triple);
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(
        join(legacyDir, "bt-shell.version.json"),
        JSON.stringify({
          tag: "v0.0.1",
          pluginVersion: "0.0.1",
          asset: "bt-shell.exe",
          sha256: "deadbeef",
          size: 1,
          downloadedAt: "2020-01-01T00:00:00.000Z",
          sourceUrl: "https://example.invalid/old",
          runtime: "tauri",
          legacyNote: "keep-me",
        }),
      );

      const status = await bin.ensureBinary(30_000);
      assert.equal(status.state, "ready", status.reason);
      const sidecar = JSON.parse(readFileSync(bin.cachedSidecarPath(), "utf-8"));
      assert.equal(sidecar.runtime, "electron", "runtime 覆盖为 electron");
      assert.equal(sidecar.archive, info.assetName, "新增 archive 字段");
      assert.equal(sidecar.legacyNote, "keep-me", "未知旧字段保留");
      assert.equal(sidecar.tag, `v${VERSION}`);
      assert.equal(server.counts.zip, 1);

      // runtime 不匹配 → 必须重下（不是只看 sha/exe 存在）
      const broken = JSON.parse(readFileSync(bin.cachedSidecarPath(), "utf-8"));
      broken.runtime = "tauri";
      writeFileSync(bin.cachedSidecarPath(), JSON.stringify(broken, null, 2));
      const bin2 = await freshBinary();
      const redownloaded = await bin2.ensureBinary(30_000);
      assert.equal(redownloaded.state, "ready", redownloaded.reason);
      assert.equal(server.counts.zip, 2, "runtime 不匹配时重新下载");
      const healed = JSON.parse(readFileSync(bin2.cachedSidecarPath(), "utf-8"));
      assert.equal(healed.runtime, "electron");
    } finally {
      await server.close();
    }
  });
});

// ---- zip 解压安全：声明值不可信 / 实际超限 ----

/** 改写中央目录里某条目的「解压后大小」声明（只改声明，不动压缩数据）。 */
function patchDeclaredSize(zip, name, size) {
  const buf = Buffer.from(zip);
  let offset = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  while (offset >= 0 && buf.readUInt32LE(offset) === 0x02014b50) {
    const nameLength = buf.readUInt16LE(offset + 28);
    const entryName = buf.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    if (entryName === name) {
      buf.writeUInt32LE(size, offset + 24);
      return buf;
    }
    offset += 46 + nameLength + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
  }
  throw new Error(`zip 中央目录里找不到条目：${name}`);
}

async function withTempZip(zip, fn) {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const base = mkdtempSync(join(tmpdir(), "bt-unzip-test-"));
  try {
    const zipPath = join(base, "case.zip");
    writeFileSync(zipPath, zip);
    await fn(zipPath, join(base, "out"), base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

test("中央目录声明大小与实际不符：解压失败且不留下半截文件", async () => {
  const { extractZip } = await import("../../dist/util/unzip.js");
  const payload = "actual-bytes-much-longer-than-declared".repeat(20);
  const zip = patchDeclaredSize(makeZip([{ name: "a.txt", data: payload }]), "a.txt", 3);
  await withTempZip(zip, async (zipPath, out) => {
    await assert.rejects(() => extractZip(zipPath, out), /声明不符/);
    assert.ok(!existsSync(join(out, "a.txt")), "声明不符时删除已写出的文件");
    assert.deepEqual(readdirSync(out), [], "目标目录不残留条目");
  });
});

test("实际解压超过上限：声明值很小但实际超限，流式计数中止并删除半截文件", async () => {
  const { extractZip } = await import("../../dist/util/unzip.js");
  // 声明 100 字节（小于上限），实际 deflate 展开 8 KiB → 必须靠实际写出字节计数拦下
  const zip = patchDeclaredSize(
    makeZip([{ name: "bomb.bin", data: Buffer.alloc(8192, 0x41) }]),
    "bomb.bin",
    100,
  );
  await withTempZip(zip, async (zipPath, out) => {
    await assert.rejects(() => extractZip(zipPath, out, { maxEntryBytes: 1024 }), /超过上限/);
    assert.ok(!existsSync(join(out, "bomb.bin")), "超限中止后不留半截文件");
    assert.deepEqual(readdirSync(out), [], "目标目录不残留条目");
  });
});

test("解压目录条目安全性：路径穿越条目被拒绝", async () => {
  const { extractZip } = await import("../../dist/util/unzip.js");
  const zip = makeZip([{ name: "../escape.txt", data: "x" }]);
  await withTempZip(zip, async (zipPath, out, base) => {
    await assert.rejects(() => extractZip(zipPath, out), /路径穿越/);
    assert.ok(!existsSync(join(base, "escape.txt")), "未写出目标目录之外的文件");
    assert.deepEqual(readdirSync(out), [], "目标目录未落任何条目");
  });
});
