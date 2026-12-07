#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { dirname, join, relative, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";

/** 把 glob 转成正则；只支持 `*`、`**`、`?` 与路径分隔符。 */
function globToRegExp(pattern) {
  const normalized = pattern.replace(/\\/g, "/");
  let source = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        index += 1;
        if (normalized[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

/** 展开 `{ts,js}` 形式的扩展名分支；不支持嵌套花括号。 */
function expandBraces(pattern) {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  const close = pattern.indexOf("}", open);
  if (close < 0) return [pattern];
  const prefix = pattern.slice(0, open);
  const body = pattern.slice(open + 1, close);
  const suffix = pattern.slice(close + 1);
  const expanded = [];
  for (const option of body.split(",")) {
    expanded.push(...expandBraces(`${prefix}${option}${suffix}`));
  }
  return expanded;
}

function walkFiles(root, output = []) {
  if (!existsSync(root)) return output;
  for (const name of readdirSync(root)) {
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
    const full = join(root, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walkFiles(full, output);
    else output.push(full);
  }
  return output;
}

function layerOf(file, layers, root) {
  const rel = relative(root, file).replace(/\\/g, "/");
  for (const [layer, patterns] of Object.entries(layers.layers)) {
    for (const pattern of patterns) {
      for (const expanded of expandBraces(pattern)) {
        if (globToRegExp(expanded).test(rel)) return layer;
      }
    }
  }
  return null;
}

function resolveLocalImport(spec, fromFile) {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    base.replace(/\.js$/, ".tsx"),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.jsx`,
    `${base}.cjs`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
    join(base, "index.js"),
    join(base, "index.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function importsOf(source) {
  const specs = [];
  const patterns = [
    /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /require\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source)) !== null) specs.push(match[1]);
  }
  return specs;
}

const SYMBOL_RULES = [
  {
    id: "R2",
    layers: ["ui"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".html"],
    pattern: /\b(Input|Page|Network|Runtime|DOM|Emulation|Target|Accessibility|Browser)\.[A-Za-z]/,
  },
  {
    id: "R3",
    layers: ["driver"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".html"],
    pattern: /annotat|panel|overlay|inject|record|download-history|批注|面板/i,
  },
  {
    id: "R4",
    layers: ["ops"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".html"],
    pattern: /from\s+["']electron["']|webContents|debugger\.|BrowserWindow|\b(Input|Page|Network|Runtime|Emulation|Target)\.[A-Za-z]/,
  },
  {
    id: "R5",
    layers: ["tool"],
    extensions: [".ts", ".tsx", ".js", ".mjs"],
    pattern: /from\s+["'][^"']*\/(ops|driver|ui)\//,
  },
  {
    id: "R7",
    layers: ["ops", "driver", "transport", "ui"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".html"],
    pattern: /target_os|process\.platform|darwin|win32/,
  },
  {
    id: "R8",
    layers: ["ops", "driver"],
    extensions: [".ts", ".tsx", ".js", ".mjs", ".html"],
    pattern: /sendBeacon|__btPage|addScriptToEvaluateOnNewDocument|executeJavaScript\(/,
  },
];

/**
 * legacy 例外：数组形式按 glob 匹配（兼容旧配置）；对象形式是显式白名单，
 * 键为逐文件路径、值为原因说明，只有列出的文件被跳过。
 */
function isLegacy(file, layers, root) {
  const rel = relative(root, file).replace(/\\/g, "/");
  const legacy = layers.legacy || [];
  const patterns = Array.isArray(legacy) ? legacy : Object.keys(legacy);
  return patterns.some((pattern) => expandBraces(pattern).some((expanded) => globToRegExp(expanded).test(rel)));
}

function scanSymbols(files, layers, root, violations) {
  let legacySkipped = 0;
  for (const rule of SYMBOL_RULES) {
    for (const file of files) {
      const layer = layerOf(file, layers, root);
      if (!layer || !rule.layers.includes(layer)) continue;
      if (!rule.extensions.some((ext) => file.endsWith(ext))) continue;
      const source = readFileSync(file, "utf8");
      const lines = source.split(/\r?\n/);
      for (let index = 0; index < lines.length; index += 1) {
        if (rule.pattern.test(lines[index])) {
          violations.push({
            rule: rule.id,
            file: relative(root, file).replace(/\\/g, "/"),
            line: index + 1,
            text: lines[index].trim(),
          });
        }
      }
    }
  }
  // R8 额外扫描 frontend/src（不在五层内，但契约要求）。
  const frontendRoot = join(root, "frontend", "src");
  for (const file of walkFiles(frontendRoot)) {
    if (![".ts", ".tsx", ".js", ".mjs", ".html"].some((ext) => file.endsWith(ext))) continue;
    if (isLegacy(file, layers, root)) { legacySkipped += 1; continue; }
    const source = readFileSync(file, "utf8");
    const lines = source.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (/sendBeacon|__btPage|addScriptToEvaluateOnNewDocument|executeJavaScript\(/.test(lines[index])) {
        violations.push({
          rule: "R8",
          file: relative(root, file).replace(/\\/g, "/"),
          line: index + 1,
          text: lines[index].trim(),
        });
      }
    }
  }
  return legacySkipped;
}

/**
 * 检查一个项目的分层与符号规则。
 * @param root 项目根目录
 * @param layers 层 → glob 映射
 * @returns { violations, fileCount }
 */
export function checkLayering(root, layers) {
  const violations = [];
  const files = [...walkFiles(join(root, "src")), ...walkFiles(join(root, "electron"))];
  // R1 同时覆盖 TS/TSX 与 JS 变体，避免用非 .ts 后缀绕过依赖方向检查。
  const scriptFiles = files.filter((file) => [".ts", ".tsx", ".js", ".mjs", ".jsx", ".cjs"].some((ext) => file.endsWith(ext)));
  const layerFiles = scriptFiles.filter((file) => layerOf(file, layers, root));
  for (const file of layerFiles) {
    const fromLayer = layerOf(file, layers, root);
    const source = readFileSync(file, "utf8");
    for (const spec of importsOf(source)) {
      const targetFile = resolveLocalImport(spec, file);
      if (!targetFile) continue;
      const toLayer = layerOf(targetFile, layers, root);
      if (!toLayer || toLayer === fromLayer) continue;
      const allowed = layers.allowed[fromLayer] || [];
      if (toLayer !== "shared" && !allowed.includes(toLayer)) {
        violations.push({
          rule: "R1",
          file: relative(root, file).replace(/\\/g, "/"),
          line: 0,
          text: `${fromLayer} → ${toLayer}: ${spec}`,
        });
      }
    }
  }
  const legacySkipped = scanSymbols(files, layers, root, violations);
  return { violations, fileCount: layerFiles.length, legacySkipped };
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(process.argv[2] || join(here, ".."));
  const layers = JSON.parse(readFileSync(join(root, "layers.json"), "utf8"));
  const { violations, fileCount, legacySkipped } = checkLayering(root, layers);
  if (violations.length === 0) {
    const legacyNote = legacySkipped > 0 ? `, legacy excluded: ${legacySkipped} file(s)` : "";
    console.log(`G1 layering: 0 violation(s), ${fileCount} file(s) scanned${legacyNote}`);
    return;
  }
  for (const item of violations) {
    const location = item.line > 0 ? `${item.file}:${item.line}` : item.file;
    console.error(`${item.rule} ${location}: ${item.text}`);
  }
  console.error(`G1 layering: ${violations.length} violation(s)`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
