import assert from "node:assert/strict";
import test from "node:test";
import {
  queryVisibleCenter,
  requireElementRect,
  requireVisibleCenter,
} from "./selector.js";
import { normalizeUrl } from "./navigate.js";
import { FakeDriver } from "./testing/fake-driver.js";

const visible = {
  exists: true,
  visible: true,
  center: { x: 40, y: 50 },
  rect: { x: 30, y: 40, width: 20, height: 20 },
};

test("normalizeUrl keeps schemes and defaults bare domains to http", () => {
  assert.equal(normalizeUrl("example.com"), "http://example.com");
  assert.equal(normalizeUrl("https://example.com"), "https://example.com");
  assert.equal(normalizeUrl("//example.com"), "https://example.com");
  assert.throws(() => normalizeUrl("   "), /url is required/);
});

test("queryVisibleCenter returns the intersection center", async () => {
  const driver = new FakeDriver({ evaluate: () => visible });
  const result = await queryVisibleCenter(driver, "#item", 1000);
  assert.equal(result.visible, true);
  assert.deepEqual(result.center, { x: 40, y: 50 });
});

test("requireVisibleCenter scrolls once and re-measures", async () => {
  let scrolled = false;
  const driver = new FakeDriver({
    evaluate: (script) => {
      if (script.includes("scrollIntoView")) {
        scrolled = true;
        return true;
      }
      return scrolled ? visible : { exists: true, visible: false, reason: "outside viewport" };
    },
  });
  const center = await requireVisibleCenter(driver, "#item", 1000, true);
  assert.deepEqual(center, { x: 40, y: 50 });
  assert.equal(scrolled, true);
});

test("requireVisibleCenter reports missing and hidden targets", async () => {
  const missing = new FakeDriver({ evaluate: () => ({ exists: false, visible: false }) });
  await assert.rejects(() => requireVisibleCenter(missing, "#none", 1000, false), /element not found/);

  const hidden = new FakeDriver({
    evaluate: () => ({ exists: true, visible: false, reason: "clipped by ancestor" }),
  });
  await assert.rejects(
    () => requireVisibleCenter(hidden, "#hidden", 1000, false),
    /target center not visible \(#hidden\): clipped by ancestor/,
  );
});

test("requireElementRect rejects zero-size elements", async () => {
  const driver = new FakeDriver({
    evaluate: (script) =>
      script.includes("scrollIntoView")
        ? true
        : { exists: true, visible: false, rect: { x: 0, y: 0, width: 0, height: 0 } },
  });
  await assert.rejects(() => requireElementRect(driver, "#empty", 1000), /zero size/);
});
