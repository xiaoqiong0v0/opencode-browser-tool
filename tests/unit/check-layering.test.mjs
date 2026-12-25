import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { checkLayering } from "../../scripts/check-layering.mjs";

function write(root, relativePath, content) {
  const full = join(root, relativePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

const config = {
  layers: {
    driver: ["electron/driver/**/*.{ts,tsx,js,mjs}"],
    ops: ["electron/ops/**/*.{ts,tsx,js,mjs}"],
    transport: ["electron/transport/**/*.{ts,tsx,js,mjs}"],
    ui: ["electron/ui/**/*.{ts,tsx,js,mjs}", "frontend/src/**/*.{ts,tsx,js,mjs}"],
    shared: ["electron/shared/**/*.{ts,tsx,js,mjs}"],
    tool: ["src/**/*.{ts,tsx,js,mjs}"],
  },
  allowed: {
    driver: ["shared"],
    ops: ["driver", "shared"],
    transport: ["ops", "shared"],
    ui: ["transport", "shared"],
    tool: ["transport", "shared"],
    shared: [],
  },
  legacy: [],
};

test("clean layering reports zero violations", () => {
  const root = mkdtempSync(join(tmpdir(), "bt-layering-clean-"));
  try {
    write(root, "electron/shared/types.ts", "export type Value = number;\n");
    write(root, "electron/driver/d.ts", 'import type { Value } from "../shared/types.js";\nexport const v: Value = 1;\n');
    write(root, "electron/ops/o.ts", 'import type { Value } from "../shared/types.js";\nexport const x: Value = 2;\n');
    write(root, "electron/ui/u.ts", 'import type { Value } from "../shared/types.js";\nexport const y: Value = 3;\n');
    const result = checkLayering(root, config);
    assert.deepEqual(result.violations, []);
    assert.ok(result.fileCount >= 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("forbidden edge is reported with source and target layers", () => {
  const root = mkdtempSync(join(tmpdir(), "bt-layering-edge-"));
  try {
    write(root, "electron/ops/o.ts", "export const x = 1;\n");
    write(root, "electron/driver/d.ts", 'import { x } from "../ops/o.js";\nexport const y = x;\n');
    const result = checkLayering(root, config);
    assert.equal(result.violations.length, 1);
    assert.equal(result.violations[0].rule, "R1");
    assert.match(result.violations[0].text, /driver → ops/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("symbol rules flag CDP names in ui and domain words in driver", () => {
  const root = mkdtempSync(join(tmpdir(), "bt-layering-symbols-"));
  try {
    write(root, "electron/ui/u.ts", "const x = Input.dispatchMouseEvent;\n");
    write(root, "electron/driver/d.ts", "const annotation = 1;\n");
    const result = checkLayering(root, config);
    const rules = result.violations.map((item) => item.rule).sort();
    assert.deepEqual(rules, ["R2", "R3"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("R1 catches dynamic import and require in non-ts modules", () => {
  const root = mkdtempSync(join(tmpdir(), "bt-layering-dynamic-"));
  try {
    write(root, "electron/ops/o.mjs", "export const x = 1;\n");
    write(root, "electron/driver/dyn.mjs", 'const m = await import("../ops/o.mjs");\n');
    write(root, "electron/driver/req.tsx", 'const m = require("../ops/o.mjs");\n');
    const result = checkLayering(root, config);
    const r1 = result.violations.filter((item) => item.rule === "R1");
    assert.equal(r1.length, 2, JSON.stringify(result.violations));
    assert.ok(r1.every((item) => /driver → ops/.test(item.text)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("explicit legacy whitelist only skips the named file", () => {
  const root = mkdtempSync(join(tmpdir(), "bt-layering-whitelist-"));
  try {
    write(root, "frontend/src/page-bridge.ts", "window.__btPage = {};\n");
    write(root, "frontend/src/other.ts", "window.__btPage = {};\n");
    const result = checkLayering(root, {
      ...config,
      legacy: { "frontend/src/page-bridge.ts": "P2 重写前的显式例外" },
    });
    assert.equal(result.legacySkipped, 1);
    const r8 = result.violations.filter((item) => item.rule === "R8");
    assert.equal(r8.length, 1, JSON.stringify(result.violations));
    assert.equal(r8[0].file, "frontend/src/other.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
