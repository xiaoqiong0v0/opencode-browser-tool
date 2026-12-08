// 单测夹具：最小 zip 生成器 + Release 假服务器（不引入第三方解压/压缩依赖）。
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

/**
 * 生成 zip（默认 deflate；空文件用 stored），中央目录/本地头均完整。
 * @param {{name: string, data: Buffer|string, store?: boolean}[]} entries
 */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), "utf8");
    const store = entry.store === true || raw.length === 0;
    const compressed = store ? raw : deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode ?? 0o644) << 16) | 0x10, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + compressed.length;
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

export function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** 起一个 Release 假服务器：`/v<version>/SHA256SUMS` + `/v<version>/<asset>`。 */
export async function startReleaseServer({ version, assetName, zip, sumsHash }) {
  const counts = { sums: 0, zip: 0 };
  const hash = sumsHash ?? sha256(zip);
  const server = createServer((req, res) => {
    const sumsPath = `/v${version}/SHA256SUMS`;
    const assetPath = `/v${version}/${assetName}`;
    if (req.url === sumsPath) {
      counts.sums += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`${hash}  ${assetName}\n`);
      return;
    }
    if (req.url === assetPath) {
      counts.zip += 1;
      res.writeHead(200, { "Content-Type": "application/zip", "Content-Length": String(zip.length) });
      res.end(zip);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    counts,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/**
 * 在隔离的 HOME / USERPROFILE 下执行（插件数据目录落在临时 home 内），并恢复原环境。
 * @param {(home: string) => Promise<void>} fn
 */
export async function withTempHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "bt-binary-test-"));
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    BT_SHELL_VERSION: process.env.BT_SHELL_VERSION,
    BT_SHELL_DOWNLOAD_BASE: process.env.BT_SHELL_DOWNLOAD_BASE,
    BT_SHELL_NO_DOWNLOAD: process.env.BT_SHELL_NO_DOWNLOAD,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.BT_SHELL_NO_DOWNLOAD;
  try {
    await fn(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
}
