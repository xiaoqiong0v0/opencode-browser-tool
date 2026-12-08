import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOps, isOpsCommand, type OpsOptions } from "./index.js";
import { silentLogger } from "../shared/logger.js";
import { FakeDriver } from "./testing/fake-driver.js";

function runtime(driver: FakeDriver, options?: OpsOptions) {
  return createOps(
    {
      driver,
      logger: silentLogger,
      clock: () => 1000,
      defaultTimeoutMs: 2000,
    },
    options,
  );
}

/** 元素中心 + 命中脚本共用的几何返回值。 */
const visibleCenter = {
  exists: true,
  visible: true,
  center: { x: 10, y: 20 },
  rect: { x: 0, y: 10, width: 20, height: 20 },
};

/** 按脚本内容分派的评估器：聚焦/全选/读回各自返回不同结果。 */
function fieldDriver(initial: string, options: { ignoreDelete?: boolean } = {}) {
  let value = initial;
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("document.activeElement === el")) return { ok: true };
      if (script.includes("setSelectionRange")) return { ok: true };
      if (script.includes("return { value:")) return { value };
      return null;
    },
  });
  // 模拟真实输入：insertText 替换选中内容，Delete 清空。
  const insert = driver.target().input.insertText;
  driver.target().input.insertText = async (text: string) => {
    value = text;
    return insert(text);
  };
  const press = driver.target().input.pressKey;
  driver.target().input.pressKey = async (name: string, modifiers?: number) => {
    if (!options.ignoreDelete && (name === "Delete" || name === "Backspace")) value = "";
    return press(name, modifiers);
  };
  return { driver, setValue: (next: string) => { value = next; } };
}

test("fill focuses, selects all and inserts the replacement value", async () => {
  const { driver } = fieldDriver("old");
  const ops = runtime(driver);
  const data = await ops.execute("fill", { selector: "#name", value: "new" });
  assert.deepEqual(data, { filled: true });
  assert.equal(driver.callsOf("evaluate").length >= 3, true);
  const inserts = driver.callsOf("input.insertText");
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].args, "new");
  assert.equal(driver.callsOf("input.pressKey").length, 0, "non-empty fill must not press Delete");
});

test("fill rejects an empty selector before touching the page", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("fill", { value: "x" }), /selector is required/);
  assert.equal(driver.callsOf("evaluate").length, 0);
});

test("fill reports a verification mismatch instead of a fake success", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("document.activeElement === el")) return { ok: true };
      if (script.includes("return { value:")) return { value: "unchanged" };
      return { ok: true };
    },
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("fill", { selector: "#name", value: "new", timeout: 100 }),
    /fill verification failed/,
  );
});

test("fill on a missing element surfaces the page error", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => (script.includes("querySelector") ? { error: "element not found" } : null),
  });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("fill", { selector: "#nope", value: "x" }), /element not found/);
  assert.equal(driver.callsOf("input.insertText").length, 0);
});

test("fill rejects an unfocusable element", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => (script.includes("document.activeElement === el") ? { ok: false } : { ok: true }),
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("fill", { selector: "#div", value: "x" }),
    /element is not focusable/,
  );
});

test("clear selects all and presses Delete", async () => {
  const { driver } = fieldDriver("");
  const ops = runtime(driver);
  const data = await ops.execute("clear", { selector: "#name" });
  assert.deepEqual(data, { cleared: true });
  assert.deepEqual(driver.callsOf("input.pressKey")[0].args, { name: "Delete", modifiers: 0 });
});

test("clear fails when the field still has text", async () => {
  const { driver } = fieldDriver("stuck", { ignoreDelete: true });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("clear", { selector: "#name", timeout: 100 }),
    /clear verification failed/,
  );
});

test("fill with an empty value clears via Delete instead of insertText", async () => {
  const { driver } = fieldDriver("old");
  const ops = runtime(driver);
  const data = await ops.execute("fill", { selector: "#name", value: "" });
  assert.deepEqual(data, { filled: true });
  assert.equal(driver.callsOf("input.insertText").length, 0);
  assert.equal((driver.callsOf("input.pressKey")[0].args as { name: string }).name, "Delete");
});

test("select uses arrow keys for a single-value select and verifies the result", async () => {
  let current = "a";
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("targetIndex")) {
        return { multiple: false, size: 0, selectedIndex: 0, targetIndex: 2 };
      }
      if (script.includes("document.activeElement === el")) return { ok: true };
      if (script.includes("return { value:")) return { value: current };
      return { ok: true };
    },
  });
  // 两次 ArrowDown 后读回命中目标值。
  const originalPressKey = driver.target().input.pressKey;
  driver.target().input.pressKey = async (name: string, modifiers?: number) => {
    current = "c";
    return originalPressKey(name, modifiers);
  };
  const ops = runtime(driver);
  const data = await ops.execute("select", { selector: "#pick", value: "c" });
  assert.deepEqual(data, { selected: true, value: "c" });
  const keys = driver.callsOf("input.pressKey").map((call) => (call.args as { name: string }).name);
  assert.deepEqual(keys, ["ArrowDown", "ArrowDown"]);
});

test("select verifies the option value when the input matched a label", async () => {
  let current = "a";
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("targetIndex")) {
        return {
          multiple: false,
          size: 0,
          selectedIndex: 0,
          targetIndex: 2,
          matchedBy: "label",
          targetValue: "c",
        };
      }
      if (script.includes("document.activeElement === el")) return { ok: true };
      if (script.includes("return { value:")) return { value: current };
      return { ok: true };
    },
  });
  const originalPressKey = driver.target().input.pressKey;
  driver.target().input.pressKey = async (name: string, modifiers?: number) => {
    current = "c";
    return originalPressKey(name, modifiers);
  };
  const ops = runtime(driver);
  const data = await ops.execute("select", { selector: "#pick", value: "Charlie" });
  assert.deepEqual(data, { selected: true, value: "c" });
});

test("select rejects an unknown option", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => (script.includes("targetIndex")
      ? { multiple: false, size: 0, selectedIndex: 0, targetIndex: -1 }
      : null),
  });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("select", { selector: "#pick", value: "zz" }), /option not found: zz/);
});

test("select falls back to DOM assignment for multi-selects and dispatches change", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("targetIndex")) return { multiple: true, size: 4, selectedIndex: 0, targetIndex: 1 };
      if (script.includes("dispatchEvent")) return { ok: true, value: "b", text: "B" };
      return null;
    },
  });
  const ops = runtime(driver);
  const data = await ops.execute("select", { selector: "#pick", value: "b" });
  assert.deepEqual(data, { selected: true, value: "b" });
  const setterScript = driver.callsOf("evaluate").map((call) => (call.args as { script: string }).script);
  assert.equal(setterScript.some((script) => script.includes('new Event("change"')), true);
  assert.equal(driver.callsOf("input.pressKey").length, 0);
});

test("type appends unicode text without selecting and reports char count", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => (script.includes("document.activeElement === el") ? { ok: true } : null),
  });
  const ops = runtime(driver);
  const data = await ops.execute("type", { selector: "#editor", text: "你好😀ab", enter: true });
  assert.deepEqual(data, { inserted: 5, focused: true, entered: true });
  assert.deepEqual(driver.callsOf("input.insertText")[0].args, "你好😀ab");
  assert.equal(driver.callsOf("evaluate").some((call) => String((call.args as { script: string }).script).includes("setSelectionRange")), false);
  assert.equal(driver.callsOf("input.pressKey")[0].args && (driver.callsOf("input.pressKey")[0].args as { name: string }).name, "Enter");
});

test("type rejects empty text and oversized payloads", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("type", { text: "" }), /text is required/);
  await assert.rejects(() => ops.execute("type", { text: "a".repeat(8193) }), /text too large/);
  assert.equal(driver.callsOf("input.insertText").length, 0);
});

test("hover moves to the visible center and confirms :hover", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes(":hover")) return { hovered: true };
      return visibleCenter;
    },
  });
  const ops = runtime(driver);
  const data = await ops.execute("hover", { selector: "#menu" });
  assert.deepEqual(data, { hovered: true, x: 10, y: 20 });
  const mouse = driver.callsOf("input.mouse").map((call) => (call.args as { type: string }).type);
  assert.deepEqual(mouse, ["mouseMoved"]);
});

test("hover fails when the element never becomes :hover", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => (script.includes(":hover") ? { hovered: false } : visibleCenter),
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("hover", { selector: "#menu", timeout: 100 }),
    /hover verification failed/,
  );
});

test("hover refuses an invisible target", async () => {
  const driver = new FakeDriver({
    evaluate: () => ({ exists: true, visible: false, reason: "element is hidden" }),
  });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("hover", { selector: "#hidden" }), /target center not visible/);
  assert.equal(driver.callsOf("input.mouse").length, 0);
});

test("press-key requires a key and dispatches press + release", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("press-key", {}), /key is required/);
  const data = await ops.execute("press-key", { key: "Enter" });
  assert.deepEqual(data, { pressed: "Enter" });
  const types = driver.callsOf("input.key").map((call) => (call.args as { type: string }).type);
  // Enter 是文本键：原生路径为 keyDown → char → keyUp（char 负责真正的换行/提交）。
  assert.deepEqual(types, ["keyDown", "char", "keyUp"]);
});

test("press-key rejects unsupported key names", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("press-key", { key: "NotAKey" }), /unsupported key/);
});

test("scroll dispatches a wheel event and reports stability", async () => {
  const driver = new FakeDriver({
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0 },
    evaluate: () => ({ x: 0, y: 300 }),
  });
  const ops = runtime(driver);
  const data = (await ops.execute("scroll", { direction: "down", amount: 300 })) as Record<string, unknown>;
  assert.equal(data.scrolled, true);
  assert.equal(data.stable, true);
  assert.equal(data.y, 300);
  const wheel = driver.callsOf("input.wheel")[0].args as { deltaY: number; x: number; y: number };
  assert.equal(wheel.deltaY, 300);
  assert.deepEqual([wheel.x, wheel.y], [400, 300]);
});

test("scroll accepts explicit dx/dy offsets and ignores direction", async () => {
  const driver = new FakeDriver({
    viewport: { width: 800, height: 600, scrollX: 0, scrollY: 0 },
    evaluate: () => ({ x: 30, y: 40 }),
  });
  const ops = runtime(driver);
  const data = (await ops.execute("scroll", { dx: 30, dy: 40, direction: "up" })) as Record<string, unknown>;
  assert.equal(data.scrolled, true);
  const wheel = driver.callsOf("input.wheel")[0].args as { deltaX: number; deltaY: number };
  assert.equal(wheel.deltaX, 30);
  assert.equal(wheel.deltaY, 40);
});

test("scroll rejects an unknown direction before touching the page", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("scroll", { direction: "diagonal" }), /unknown direction: diagonal/);
  assert.equal(driver.callsOf("input.wheel").length, 0);
});

test("scroll with a selector moves the container instead of the page", async () => {
  const driver = new FakeDriver({
    evaluate: () => ({ ok: true, x: 0, y: 120 }),
  });
  const ops = runtime(driver);
  const data = (await ops.execute("scroll", { selector: "#list", direction: "down", amount: 120 })) as Record<string, unknown>;
  assert.equal(data.y, 120);
  assert.equal(driver.callsOf("input.wheel").length, 0);
  assert.equal(
    driver.callsOf("evaluate").some((call) => String((call.args as { script: string }).script).includes("scrollTop")),
    true,
  );
});

test("scroll-to-element reports reached when the element enters the viewport", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("scrollIntoView")) return true;
      if (script.includes("inViewport")) return { exists: true, inViewport: true };
      return null;
    },
  });
  const ops = runtime(driver);
  const data = (await ops.execute("scroll-to-element", { selector: "#deep" })) as Record<string, unknown>;
  assert.equal(data.reached, true);
  assert.equal(data.inViewport, true);
});

test("scroll-to-element reports reached:false with a reason on timeout", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("scrollIntoView")) return true;
      if (script.includes("inViewport")) return { exists: true, inViewport: false };
      return null;
    },
  });
  const ops = runtime(driver);
  const data = (await ops.execute("scroll-to-element", { selector: "#deep", timeout: 100 })) as Record<string, unknown>;
  assert.equal(data.reached, false);
  assert.equal(typeof data.reason, "string");
});

test("scroll-to-element rejects a missing element", async () => {
  const driver = new FakeDriver({ evaluate: () => false });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("scroll-to-element", { selector: "#gone" }), /element not found/);
});

test("element-state returns the page snapshot", async () => {
  const snapshot = {
    exists: true,
    visible: true,
    enabled: true,
    tag: "input",
    text: "hello",
    rect: { x: 1, y: 2, w: 3, h: 4 },
  };
  const driver = new FakeDriver({ evaluate: () => snapshot });
  const ops = runtime(driver);
  const data = await ops.execute("element-state", { selector: "#name" });
  assert.deepEqual(data, snapshot);
});

test("element-state requires a selector", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("element-state", {}), /selector is required/);
});

test("dropdown-options returns the option list", async () => {
  const options = { options: [{ value: "a", text: "A", selected: true }] };
  const driver = new FakeDriver({ evaluate: () => options });
  const ops = runtime(driver);
  const data = await ops.execute("dropdown-options", { selector: "#pick" });
  assert.deepEqual(data, options);
});

test("visible-html defaults to removing scripts and keeps comments", async () => {
  const driver = new FakeDriver({ evaluate: () => ({ html: "<div>x</div>", truncated: false }) });
  const ops = runtime(driver);
  const data = await ops.execute("visible-html", {});
  assert.deepEqual(data, { html: "<div>x</div>", truncated: false });
  const script = String((driver.callsOf("evaluate")[0].args as { script: string }).script);
  assert.equal(script.includes("if (true && clone.querySelectorAll)"), true);
  assert.equal(script.includes("if (false && document.createTreeWalker)"), true);
  assert.equal(script.includes("20000"), true);
});

test("visible-html honours removeComments/maxLength and reports truncation", async () => {
  const driver = new FakeDriver({ evaluate: () => ({ html: "<a>", truncated: true }) });
  const ops = runtime(driver);
  const data = await ops.execute("visible-html", {
    selector: "#main",
    removeScripts: false,
    removeComments: true,
    maxLength: 10,
  });
  assert.deepEqual(data, { html: "<a>", truncated: true });
  const script = String((driver.callsOf("evaluate")[0].args as { script: string }).script);
  assert.equal(script.includes('"#main"'), true);
  assert.equal(script.includes("if (false && clone.querySelectorAll)"), true);
  assert.equal(script.includes("if (true && document.createTreeWalker)"), true);
  assert.equal(script.includes("html.length > 10"), true);
});

test("visible-html surfaces page errors", async () => {
  const driver = new FakeDriver({ evaluate: () => ({ error: "element not found" }) });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("visible-html", { selector: "#gone" }), /element not found/);
});

test("wait-for-selector polls until the element appears", async () => {
  let calls = 0;
  const driver = new FakeDriver({
    evaluate: () => {
      calls += 1;
      return calls >= 3;
    },
  });
  const ops = runtime(driver);
  const data = await ops.execute("wait-for-selector", { selector: "#late", timeout: 2000 });
  assert.deepEqual(data, { found: true });
  assert.equal(calls >= 3, true);
});

test("wait-for-selector returns found:false on timeout", async () => {
  const driver = new FakeDriver({ evaluate: () => false });
  const ops = runtime(driver);
  const data = await ops.execute("wait-for-selector", { selector: "#never", timeout: 150 });
  assert.deepEqual(data, { found: false });
});

test("wait-for-selector requires a selector", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("wait-for-selector", {}), /selector is required/);
});

test("upload-file mounts the file and verifies the readback", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => (script.includes("el.files") ? { count: 1, names: ["package.json"] } : null),
  });
  const ops = runtime(driver);
  const data = await ops.execute("upload-file", {
    selector: "#file",
    filePath: "package.json",
  });
  assert.deepEqual(data, { uploaded: true });
  const call = driver.callsOf("files.setInputFiles")[0].args as { selector: string; files: string[] };
  assert.equal(call.selector, "#file");
  assert.equal(call.files.length, 1);
});

test("upload-file rejects a missing file before touching the page", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("upload-file", { selector: "#file", filePath: "no/such/file.txt" }),
    /file not found/,
  );
  assert.equal(driver.callsOf("files.setInputFiles").length, 0);
});

test("upload-file reports a failed readback", async () => {
  const driver = new FakeDriver({
    evaluate: () => ({ count: 0, names: [] }),
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("upload-file", {
      selector: "#file",
      filePath: "package.json",
    }),
    /upload verification failed/,
  );
});

test("upload-file allows a file inside the configured roots", async () => {
  const driver = new FakeDriver({
    evaluate: (script) => (script.includes("el.files") ? { count: 1, names: ["package.json"] } : null),
  });
  const ops = runtime(driver, {
    uploadRoots: { roots: [process.cwd()], baseDir: process.cwd() },
  });
  const data = await ops.execute("upload-file", { selector: "#file", filePath: "package.json" });
  assert.deepEqual(data, { uploaded: true });
});

test("upload-file rejects a file outside the configured roots", async () => {
  const outsideDir = mkdtempSync(join(tmpdir(), "bt-upload-outside-"));
  const outsideFile = join(outsideDir, "secret.txt");
  writeFileSync(outsideFile, "x");
  try {
    const driver = new FakeDriver();
    const ops = runtime(driver, {
      uploadRoots: { roots: [process.cwd()], baseDir: process.cwd() },
    });
    await assert.rejects(
      () => ops.execute("upload-file", { selector: "#file", filePath: outsideFile }),
      /outside the allowed directories/,
    );
    assert.equal(driver.callsOf("files.setInputFiles").length, 0);
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("upload-file requires selector and filePath", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("upload-file", { filePath: "a" }), /selector is required/);
  await assert.rejects(() => ops.execute("upload-file", { selector: "#file" }), /filePath is required/);
});

test("accessibility returns the driver tree", async () => {
  const driver = new FakeDriver({
    accessibility: () => ({ role: "WebArea", name: "doc", children: [{ role: "button", name: "Go" }] }),
  });
  const ops = runtime(driver);
  const data = (await ops.execute("accessibility", {})) as Record<string, unknown>;
  assert.equal(data.role, "WebArea");
  assert.equal((data.children as Array<Record<string, unknown>>)[0].name, "Go");
});

test("accessibility surfaces driver failures", async () => {
  const driver = new FakeDriver({
    accessibility: () => {
      throw new Error("no accessibility nodes");
    },
  });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("accessibility", {}), /no accessibility nodes/);
});

test("iframe-click maps the frame-relative center into top-level coordinates", async () => {
  const driver = new FakeDriver({
    frames: (script) => {
      if (script.includes("scrollIntoView")) return true;
      if (script.includes("elementFromPoint")) return { hit: true, hitName: "#btn", disabled: false };
      return visibleCenter;
    },
    evaluate: (script) =>
      script.includes("elementFromPoint") ? { inViewport: true, hit: true, hitName: "iframe" } : null,
  });
  driver.setFrameOrigin({ x: 100, y: 50 });
  const ops = runtime(driver);
  const data = (await ops.execute("iframe-click", {
    iframeSelector: "#frame",
    selector: "#btn",
  })) as Record<string, unknown>;
  assert.equal(data.clicked, true);
  assert.equal(data.x, 110);
  assert.equal(data.y, 70);
  const mouse = driver.callsOf("input.mouse")[0].args as { x: number; y: number };
  assert.deepEqual([mouse.x, mouse.y], [110, 70]);
});

test("iframe-click refuses an element covered inside the frame", async () => {
  const driver = new FakeDriver({
    frames: (script) => {
      if (script.includes("scrollIntoView")) return true;
      if (script.includes("elementFromPoint")) return { hit: false, hitName: "div.overlay", disabled: false };
      return visibleCenter;
    },
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("iframe-click", { iframeSelector: "#frame", selector: "#btn" }),
    /element is covered at its center/,
  );
  assert.equal(driver.callsOf("input.mouse").length, 0);
});

test("iframe-click refuses a target whose top-level center is outside the viewport", async () => {
  const driver = new FakeDriver({
    frames: (script) => {
      if (script.includes("scrollIntoView")) return true;
      if (script.includes("elementFromPoint")) return { hit: true, hitName: "#btn", disabled: false };
      return visibleCenter;
    },
    evaluate: (script) =>
      script.includes("elementFromPoint") ? { inViewport: false, hit: true } : null,
  });
  driver.setFrameOrigin({ x: 5000, y: 5000 });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("iframe-click", { iframeSelector: "#frame", selector: "#btn" }),
    /outside the top-level viewport/,
  );
  assert.equal(driver.callsOf("input.mouse").length, 0);
});

test("iframe-click refuses a target covered by a top-level element", async () => {
  const driver = new FakeDriver({
    frames: (script) => {
      if (script.includes("scrollIntoView")) return true;
      if (script.includes("elementFromPoint")) return { hit: true, hitName: "#btn", disabled: false };
      return visibleCenter;
    },
    evaluate: (script) =>
      script.includes("elementFromPoint")
        ? { inViewport: true, hit: false, hitName: "div.page-overlay" }
        : null,
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("iframe-click", { iframeSelector: "#frame", selector: "#btn" }),
    /element is covered at its center/,
  );
  assert.equal(driver.callsOf("input.mouse").length, 0);
});

test("iframe-click refuses a disabled element inside the frame", async () => {
  const driver = new FakeDriver({
    frames: (script) => {
      if (script.includes("scrollIntoView")) return true;
      if (script.includes("elementFromPoint")) return { hit: true, hitName: "#btn", disabled: true };
      return visibleCenter;
    },
    evaluate: (script) =>
      script.includes("elementFromPoint") ? { inViewport: true, hit: true, hitName: "iframe" } : null,
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("iframe-click", { iframeSelector: "#frame", selector: "#btn" }),
    /element is disabled, click not dispatched/,
  );
  assert.equal(driver.callsOf("input.mouse").length, 0);
});

test("iframe-click requires both selectors", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("iframe-click", { selector: "#btn" }), /iframeSelector is required/);
  await assert.rejects(() => ops.execute("iframe-click", { iframeSelector: "#frame" }), /selector is required/);
});

test("iframe-fill focuses, inserts and verifies inside the frame", async () => {
  let value = "";
  const driver = new FakeDriver({
    frames: (script) => {
      if (script.includes("document.activeElement === el")) return { ok: true };
      if (script.includes("setSelectionRange")) return { ok: true };
      if (script.includes("return { value:")) return { value };
      return null;
    },
  });
  const originalInsert = driver.target().input.insertText;
  driver.target().input.insertText = async (text: string) => {
    value = text;
    return originalInsert(text);
  };
  const ops = runtime(driver);
  const data = await ops.execute("iframe-fill", {
    iframeSelector: "#frame",
    selector: "#field",
    value: "hi",
  });
  assert.deepEqual(data, { filled: true });
  assert.equal(driver.callsOf("frames.resolve").length, 1);
  assert.equal(driver.callsOf("input.insertText")[0].args, "hi");
});

test("iframe-fill reports a verification mismatch", async () => {
  const driver = new FakeDriver({
    frames: (script) => {
      if (script.includes("document.activeElement === el")) return { ok: true };
      if (script.includes("return { value:")) return { value: "stale" };
      return { ok: true };
    },
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("iframe-fill", { iframeSelector: "#frame", selector: "#field", value: "hi", timeout: 100 }),
    /iframe fill verification failed/,
  );
});

test("iframe-fill rejects a non-focusable element inside the frame", async () => {
  const driver = new FakeDriver({
    frames: (script) => (script.includes("document.activeElement === el") ? { ok: false } : null),
  });
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("iframe-fill", { iframeSelector: "#frame", selector: "#div", value: "x" }),
    /element is not focusable in iframe/,
  );
});

test("iframe commands surface a missing iframe", async () => {
  const driver = new FakeDriver();
  driver.target().frames.resolve = async () => {
    throw new Error("iframe not found: #frame");
  };
  const ops = runtime(driver);
  await assert.rejects(
    () => ops.execute("iframe-click", { iframeSelector: "#frame", selector: "#btn" }),
    /iframe not found/,
  );
});

test("isOpsCommand accepts the P2 batch and still rejects unknown names", () => {
  for (const name of [
    "fill",
    "clear",
    "select",
    "hover",
    "press-key",
    "type",
    "scroll",
    "scroll-to-element",
    "element-state",
    "dropdown-options",
    "iframe-click",
    "iframe-fill",
    "visible-html",
    "upload-file",
    "accessibility",
    "wait-for-selector",
  ]) {
    assert.equal(isOpsCommand(name), true, `${name} must be registered`);
  }
  for (const name of ["drag", "touch", "tap", "swipe"]) {
    assert.equal(isOpsCommand(name), true, `${name} must be registered`);
  }
  assert.equal(isOpsCommand("unknown-command"), false);
});
