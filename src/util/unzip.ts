//! 纯 Node 实现的 zip 解包（不引入第三方解压依赖）
//!
//! 仅支持 2.0 分发包实际会出现的特性：单磁盘、非 ZIP64、stored(0) / deflate(8)。
//! 通过**中央目录**拿大小与偏移（避免 local header 的 data descriptor 竞态），
//! 数据段用流式 pipeline 解压，避免把上百 MB 的 electron.exe 整块读进内存。
//!
//! 安全边界：
//! - 拒绝绝对路径、盘符、`..` 段与以 `/` 开头的条目（防 zip-slip）
//! - 单条目解压上限 1 GiB、总量上限 2 GiB：**按实际写出字节流式计数**（不信任中央目录声明值），
//!   超限立即中止并删除半截文件；解压完成后还要求实际字节数与声明值一致
//! - 未知压缩方法 / ZIP64 直接报错，不做猜测性降级
//! - 条目 CRC 不单独校验：整包 sha256 已在下载阶段覆盖全部字节（见 src/binary.ts）

import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  mkdirSync,
  openSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { dirname, resolve, sep } from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { createInflateRaw } from "zlib";

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT = 0xffff;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
/** 单条目解压后上限（1 GiB） */
const MAX_ENTRY_BYTES = 1024 * 1024 * 1024;
/** 整包解压后总量上限（2 GiB） */
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

/** 一次解包的结果（条目数与解压总字节数）。 */
export interface UnzipResult {
  entries: number;
  bytes: number;
}

/** 上限覆盖（缺省用内置上限；仅供测试/特殊场景显式收紧）。 */
export interface UnzipLimits {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
}

interface CentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  /** Unix 权限位（external attrs 高位；0 表示未记录） */
  mode: number;
}

/** 读取文件指定区间的字节（小段读取，不整包进内存）。 */
function readRange(path: string, start: number, length: number): Buffer {
  const fd = openSync(path, "r");
  const buffer = Buffer.alloc(length);
  try {
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, buffer, offset, length - offset, start + offset);
      if (n <= 0) throw new Error("unexpected end of file");
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
  return buffer;
}

/** EOCD 之前 20 字节处是否是 ZIP64 locator（用于区分「恰好 65535 条目」与真 ZIP64）。 */
function hasZip64Locator(path: string, eocdOffset: number): boolean {
  if (eocdOffset < 20) return false;
  try {
    return readRange(path, eocdOffset - 20, 4).readUInt32LE(0) === ZIP64_LOCATOR_SIG;
  } catch {
    return false;
  }
}

/**
 * 定位 EOCD：从文件尾部向前扫描签名。
 * 只接受注释长度恰好到文件尾的候选（数据段里可能碰巧出现同样的 4 字节）。
 */
function findEndOfCentralDirectory(path: string): { totalEntries: number; cdSize: number; cdOffset: number } {
  const size = statSync(path).size;
  if (size < EOCD_MIN_SIZE) throw new Error("zip 文件过小");
  const tailLength = Math.min(size, EOCD_MIN_SIZE + MAX_COMMENT);
  const tailStart = size - tailLength;
  const tail = readRange(path, tailStart, tailLength);
  for (let index = tail.length - EOCD_MIN_SIZE; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) !== EOCD_SIG) continue;
    const commentLength = tail.readUInt16LE(index + 20);
    if (index + EOCD_MIN_SIZE + commentLength !== tail.length) continue;
    const totalEntries = tail.readUInt16LE(index + 10);
    const cdSize = tail.readUInt32LE(index + 12);
    const cdOffset = tail.readUInt32LE(index + 16);
    // 条目数恰好 0xffff 本身不是 ZIP64 特征（可能真就是 65535 条）；再看 locator 才下结论
    const zip64 =
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff ||
      (totalEntries === 0xffff && hasZip64Locator(path, tailStart + index));
    if (zip64) throw new Error("不支持 ZIP64 分发包");
    return { totalEntries, cdSize, cdOffset };
  }
  throw new Error("找不到 zip 中央目录（文件损坏或不是 zip）");
}

/** 解析中央目录为条目列表；文件名统一转 `/` 分隔。 */
function readCentralDirectory(path: string, cdOffset: number, cdSize: number, totalEntries: number): CentralEntry[] {
  const buffer = readRange(path, cdOffset, cdSize);
  const entries: CentralEntry[] = [];
  let offset = 0;
  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIG) {
      throw new Error("zip 中央目录损坏");
    }
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const externalAttrs = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localOffset,
      mode: (externalAttrs >>> 16) & 0o777,
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** 把条目名规范化为目标绝对路径；非法/越界条目直接报错。 */
function safeTargetPath(destDir: string, entryName: string): string | null {
  const normalized = entryName.replace(/\\/g, "/");
  if (!normalized || normalized.endsWith("/")) return null; // 目录条目：由文件父目录自动创建
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`zip 条目包含绝对路径: ${entryName}`);
  }
  const segments = normalized.split("/").filter((part) => part && part !== ".");
  if (segments.includes("..")) throw new Error(`zip 条目包含路径穿越: ${entryName}`);
  const target = resolve(destDir, ...segments);
  const root = resolve(destDir) + sep;
  if (!target.startsWith(root)) throw new Error(`zip 条目越出目标目录: ${entryName}`);
  return target;
}

/** 计算 local header 之后的数据起点（中央目录不含 local header 的 name/extra 长度）。 */
function dataStartOf(path: string, localOffset: number): number {
  const header = readRange(path, localOffset, 30);
  if (header.readUInt32LE(0) !== LOCAL_SIG) throw new Error("zip local header 损坏");
  const nameLength = header.readUInt16LE(26);
  const extraLength = header.readUInt16LE(28);
  return localOffset + 30 + nameLength + extraLength;
}

/** 删除半截文件（不存在/已删则忽略）。 */
function safeRemove(path: string): void {
  try {
    if (statSync(path).isFile()) unlinkSync(path);
  } catch {
    // 文件尚未创建或已被清理
  }
}

/** 上限计数流：累计写出字节超过上限立即报错（不等整包落盘）。 */
function byteLimit(maxBytes: number, name: string): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > maxBytes) {
        callback(new Error(`zip 条目解压超过上限（${maxBytes} 字节）: ${name}`));
        return;
      }
      callback(null, chunk);
    },
  });
}

/**
 * 解压单个条目（流式；stored 直接拷贝，deflate 走 inflateRaw）。
 *
 * 安全：`cap` 同时受单条目上限与剩余总量预算约束，按**实际写出字节**计数；
 * 解压后还要求实际字节数等于中央目录声明值，防「声明小、实际大」的绕过。
 */
async function extractEntry(
  zipPath: string,
  entry: CentralEntry,
  target: string,
  cap: number,
): Promise<number> {
  if (entry.uncompressedSize > cap) throw new Error(`zip 条目过大: ${entry.name}`);
  const start = dataStartOf(zipPath, entry.localOffset);
  const end = start + entry.compressedSize - 1;
  mkdirSync(dirname(target), { recursive: true });
  if (entry.compressedSize === 0) {
    if (entry.uncompressedSize !== 0) throw new Error(`zip 条目声明大小与实际不符: ${entry.name}`);
    writeFileSync(target, Buffer.alloc(0));
    return 0;
  }
  try {
    const source = createReadStream(zipPath, { start, end });
    const limiter = byteLimit(cap, entry.name);
    if (entry.method === METHOD_STORED) {
      await pipeline(source, limiter, createWriteStream(target));
    } else if (entry.method === METHOD_DEFLATE) {
      await pipeline(source, createInflateRaw(), limiter, createWriteStream(target));
    } else {
      throw new Error(`不支持的 zip 压缩方法 ${entry.method}: ${entry.name}`);
    }
  } catch (e) {
    safeRemove(target);
    throw e;
  }
  const actual = statSync(target).size;
  if (actual !== entry.uncompressedSize) {
    safeRemove(target);
    throw new Error(
      `zip 条目大小与中央目录声明不符: ${entry.name}（声明 ${entry.uncompressedSize}，实际 ${actual}）`,
    );
  }
  return actual;
}

/**
 * 解包 zip 到目标目录（目标须为空或不存在；已存在文件会被覆盖）。
 *
 * @param zipPath zip 文件绝对路径
 * @param destDir 解包目标目录
 * @param limits 上限覆盖（缺省用内置上限）
 * @returns 条目数与解压总字节数
 */
export async function extractZip(
  zipPath: string,
  destDir: string,
  limits: UnzipLimits = {},
): Promise<UnzipResult> {
  const maxEntry = limits.maxEntryBytes ?? MAX_ENTRY_BYTES;
  const maxTotal = limits.maxTotalBytes ?? MAX_TOTAL_BYTES;
  mkdirSync(destDir, { recursive: true });
  const { totalEntries, cdSize, cdOffset } = findEndOfCentralDirectory(zipPath);
  const entries = readCentralDirectory(zipPath, cdOffset, cdSize, totalEntries);
  let count = 0;
  let bytes = 0;
  for (const entry of entries) {
    const target = safeTargetPath(destDir, entry.name);
    if (!target) continue;
    const cap = Math.min(maxEntry, maxTotal - bytes);
    if (cap <= 0) throw new Error("zip 解压总量超出上限");
    bytes += await extractEntry(zipPath, entry, target, cap);
    if (bytes > maxTotal) throw new Error("zip 解压总量超出上限");
    if (process.platform !== "win32" && entry.mode) {
      try {
        chmodSync(target, entry.mode);
      } catch {
        // 权限位写不上不影响可用性（可执行文件另有显式 chmod）
      }
    }
    count += 1;
  }
  if (count === 0) throw new Error("zip 内没有任何文件");
  return { entries: count, bytes };
}
