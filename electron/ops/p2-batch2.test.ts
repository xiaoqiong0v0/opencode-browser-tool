import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOps, type OpsOptions } from "./index.js";
import type { LogsConfig } from "./logs.js";
import { silentLogger } from "../shared/logger.js";
import { FakeDriver } from "./testing/fake-driver.js";
import type { Json } from "../shared/types.js";

/** 与 e2e 一致的可见中心返回值。 */
const visibleCenter = {
  exists: true,
  visible: true,
  center: { x: 10, y: 20 },
  rect: { x: 0, y: 10, width: 20, height: 20 },
};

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

function itemsOf(snapshot: unknown): Array<Record<string, unknown>> {
  const groups = (snapshot as { groups?: Array<{ items?: Array<Record<string, unknown>> }> }).groups ?? [];
  return groups.flatMap((group) => group.items ?? []);
}

function findDownload(snapshot: unknown, id: string): Record<string, unknown> | null {
  return itemsOf(snapshot).find((item) => item.id === id) ?? null;
}

/** FakeTabs / FakeDownloads 的测试辅助方法不在 Driver 接口里，测试内显式收窄。 */
interface TabsWithPush {
  push(url: string): number;
}
interface DownloadsWithControl {
  start(url: string, suggestedFilename: string, totalBytes?: number): string;
  update(id: string, receivedBytes: number, totalBytes?: number): void;
  finish(id: string, state?: "completed" | "failed" | "canceled", error?: string): void;
}

test("tabs commands list, open, switch and close with 0-based indices", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);

  const initial = (await ops.execute("tabs", {})) as { tabs: Array<Record<string, unknown>> };
  assert.equal(initial.tabs.length, 1);
  assert.equal(initial.tabs[0].active, true);

  await assert.rejects(() => ops.execute("tabs-new", {}), /url is required/);
  const opened = (await ops.execute("tabs-new", { url: "https://example.com/two" })) as Record<string, unknown>;
  assert.equal(opened.opened, true);
  assert.equal(opened.index, 1);
  const two = (await ops.execute("tabs", {})) as { tabs: Array<Record<string, unknown>> };
  assert.equal(two.tabs.length, 2);
  assert.equal(two.tabs[1].active, true);

  const switched = (await ops.execute("tabs-switch", { index: 0 })) as Record<string, unknown>;
  assert.equal(switched.switched, true);
  assert.equal(switched.index, 0);
  await assert.rejects(() => ops.execute("tabs-switch", {}), /index is required/);
  await assert.rejects(() => ops.execute("tabs-switch", { index: 99 }), /tab index out of range/);
  await assert.rejects(() => ops.execute("tabs-switch", { index: "x" }), /must be an integer/);

  const closed = (await ops.execute("tabs-close", { index: 1 })) as Record<string, unknown>;
  assert.equal(closed.closed, true);
  assert.equal(closed.count, 1);
  await assert.rejects(() => ops.execute("tabs-close", { index: 5 }), /tab index out of range/);
});

test("click_and_switch_tab waits for and switches to the new tab", async () => {
  const driver = new FakeDriver({ evaluate: () => visibleCenter });
  const tabs = driver.tabs as unknown as TabsWithPush;
  const mouse = driver.target().input.mouse;
  driver.target().input.mouse = async (event) => {
    if (event.type === "mouseReleased") tabs.push("https://example.com/new-tab");
    return mouse(event);
  };
  const ops = runtime(driver);
  const data = (await ops.execute("click-switch-tab", { selector: "#open" })) as Record<string, unknown>;
  assert.equal(data.clicked, true);
  assert.equal(data.index, 1);
  assert.equal(data.url, "https://example.com/new-tab");
  assert.equal(driver.callsOf("tabs.switchTo")[0].args, 1);
});

test("go-back and go-forward report missing history instead of pretending success", async () => {
  const driver = new FakeDriver({ history: { canBack: false, canForward: false } });
  const ops = runtime(driver);
  await assert.rejects(() => ops.execute("go-back", {}), /no previous history entry/);
  await assert.rejects(() => ops.execute("go-forward", {}), /no next history entry/);
});

test("console stream merges bursts, enforces the byte budget and clears", async () => {
  const logsConfig: LogsConfig = { consoleBytes: 260, networkBytes: 512, burstWindowMs: 2000 };
  const driver = new FakeDriver();
  const ops = runtime(driver, { logsConfig });

  driver.emitConsole({ level: "log", text: "dup", timestamp: 1, source: "console" });
  driver.emitConsole({ level: "log", text: "dup", timestamp: 2, source: "console" });
  const burst = (await ops.execute("console-logs", { search: "dup", group: "burst" })) as Record<string, unknown>;
  assert.equal(burst.total, 1);
  assert.equal((burst.items as Array<Record<string, unknown>>)[0].count, 2);
  const plain = (await ops.execute("console-logs", { search: "dup", group: "none" })) as Record<string, unknown>;
  assert.equal(plain.total, 2);

  for (let index = 0; index < 20; index += 1) {
    driver.emitConsole({ level: "info", text: `filler-${index}`, timestamp: 100 + index, source: "console" });
  }
  const bounded = (await ops.execute("console-logs", { type: "info" })) as Record<string, unknown>;
  assert.ok((bounded.bytes as number) <= logsConfig.consoleBytes, "console bytes stay within the budget");
  assert.ok((bounded.dropped as number) > 0, "console buffer reports dropped entries");

  const cleared = (await ops.execute("console-logs", { clear: true })) as Record<string, unknown>;
  assert.equal(cleared.clear, true);
  const empty = (await ops.execute("console-logs", {})) as Record<string, unknown>;
  assert.equal(empty.total, 0);
});

test("network stream redacts secrets by default, keeps non-secrets and merges bursts", async () => {
  const logsConfig: LogsConfig = { consoleBytes: 260, networkBytes: 512, burstWindowMs: 2000 };
  const driver = new FakeDriver();
  const ops = runtime(driver, { logsConfig });

  const headers: Array<[string, string]> = [
    ["Authorization", "Bearer secret"],
    ["Cookie", "sid=1"],
    ["Set-Cookie", "secret=1"],
    ["X-Test", "yes"],
  ];
  const base = {
    method: "GET",
    url: "https://api.example.com/data.json",
    status: 200,
    resourceType: "fetch",
    initiator: "script https://api.example.com/app.js:1",
    durationMs: 5,
    timestamp: 10,
    headers,
  };
  driver.emitNetwork({ ...base });

  const redacted = (await ops.execute("network-logs", { includeHeaders: true })) as Record<string, unknown>;
  const redactedItem = (redacted.items as Array<Record<string, unknown>>)[0];
  const redactedHeaders = redactedItem.headers as Record<string, string>;
  assert.equal(redactedHeaders.Authorization, "<redacted>");
  assert.equal(redactedHeaders.Cookie, "<redacted>");
  assert.equal(redactedHeaders["Set-Cookie"], "<redacted>");
  assert.equal(redactedHeaders["X-Test"], "yes");

  const revealed = (await ops.execute("network-logs", { includeHeaders: true, revealSecrets: true })) as Record<string, unknown>;
  const revealedHeaders = ((revealed.items as Array<Record<string, unknown>>)[0].headers) as Record<string, string>;
  assert.equal(revealedHeaders.Authorization, "Bearer secret");
  await assert.rejects(() => ops.execute("network-logs", { revealSecrets: true }), /includeHeaders/);

  driver.emitNetwork({ ...base, timestamp: 20 });
  const deduped = (await ops.execute("network-logs", { group: "burst" })) as Record<string, unknown>;
  assert.equal(deduped.total, 1);
  assert.equal((deduped.items as Array<Record<string, unknown>>)[0].count, 2);

  for (let index = 0; index < 30; index += 1) {
    driver.emitNetwork({
      method: "GET",
      url: `https://api.example.com/filler-${index}`,
      status: 200,
      resourceType: "fetch",
      initiator: "other",
      durationMs: 1,
      timestamp: 100 + index,
      headers: [],
    });
  }
  const bounded = (await ops.execute("network-logs", { group: "none" })) as Record<string, unknown>;
  assert.ok((bounded.bytes as number) <= logsConfig.networkBytes, "network bytes stay within the budget");
  assert.ok((bounded.dropped as number) > 0, "network buffer reports dropped entries");
});

test("expect_response + assert_response prefer the explicit pattern and consume the expectation once", async () => {
  const logsConfig: LogsConfig = { consoleBytes: 512, networkBytes: 8 * 1024, burstWindowMs: 2000 };
  const driver = new FakeDriver();
  const ops = runtime(driver, { logsConfig });

  const expected = (await ops.execute("expect-response", { urlPattern: "data.json" })) as Record<string, unknown>;
  assert.equal(expected.expected, true);
  assert.equal(expected.pattern, "data.json");
  assert.equal(expected.since, 1000);

  driver.emitNetwork({
    method: "GET",
    url: "https://api.example.com/data.json",
    status: 200,
    resourceType: "fetch",
    initiator: "script",
    durationMs: 3,
    timestamp: 1200,
    headers: [],
  });

  // 显式 pattern 优先：即使已记录 data.json，也只用调用方给的 other.json，故不命中。
  const explicitMiss = (await ops.execute("assert-response", { urlPattern: "other.json", timeout: 1 })) as Record<string, unknown>;
  assert.equal(explicitMiss.matched, false, "an explicit pattern must not fall back to the expected pattern");
  assert.match(String(explicitMiss.error), /no response matched/);

  // 无 pattern：复用 expect_response 记录的模式。
  const reused = (await ops.execute("assert-response", {})) as Record<string, unknown>;
  assert.equal(reused.matched, true);
  assert.equal(reused.status, 200);
  assert.equal(reused.url, "https://api.example.com/data.json");

  // 只消费一次：再次无 pattern 调用拿不到任何期望。
  const consumed = (await ops.execute("assert-response", {})) as Record<string, unknown>;
  assert.equal(consumed.matched, false);
  assert.match(String(consumed.error), /no pattern provided/);
});

test("network buffer budget is shared across tabs and evicts the oldest globally", async () => {
  const logsConfig: LogsConfig = { consoleBytes: 512, networkBytes: 600, burstWindowMs: 2000 };
  const driver = new FakeDriver();
  const ops = runtime(driver, { logsConfig });

  const urls: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const url = `https://api.example.com/entry-${index}`;
    urls.push(url);
    driver.emitNetwork({
      method: "GET",
      url,
      status: 200,
      resourceType: "fetch",
      initiator: "script",
      durationMs: 1,
      timestamp: 100 + index,
      headers: [],
      tab: index % 2,
    });
  }

  const all = (await ops.execute("network-logs", { group: "none", limit: 500 })) as Record<string, unknown>;
  const items = all.items as Array<Record<string, unknown>>;
  assert.ok((all.bytes as number) <= logsConfig.networkBytes, "the shared budget caps the total bytes across tabs");
  assert.ok((all.dropped as number) > 0, "eviction across tabs reports dropped entries");
  assert.equal(new Set(items.map((item) => item.tab)).size, 2, "both tabs keep entries, so the budget is not per tab");
  const kept = items.map((item) => String(item.url));
  assert.deepEqual(kept, urls.slice(urls.length - kept.length), "kept entries are the newest suffix in global order");
  assert.equal(kept.includes(urls[0]), false, "the globally oldest entry is evicted");
  assert.equal(kept.includes(urls[urls.length - 1]), true, "the newest entry survives");
});

test("downloads keep terminal state sticky and handle cancel/delete/clear", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bt-ops-downloads-"));
  try {
    const driver = new FakeDriver({ downloadDirectory: dir });
    const ops = runtime(driver);
    const downloads = driver.downloads as unknown as DownloadsWithControl;

    const info = (await ops.execute("download-dir", {})) as Record<string, unknown>;
    assert.equal(info.dir, dir);
    await assert.rejects(() => ops.execute("download-dir", { set: "relative/path" }), /absolute path/);

    const completedId = downloads.start("https://example.com/file.bin", "file.bin", 1000);
    downloads.update(completedId, 400, 1000);
    const started = (await ops.execute("downloads", {})) as unknown;
    const startedItem = findDownload(started, completedId);
    assert.ok(startedItem);
    assert.equal(startedItem.state, "progress");
    const path = String(startedItem.path);
    writeFileSync(path, "payload");
    downloads.finish(completedId, "completed");

    const done = findDownload(await ops.execute("downloads", {}), completedId);
    assert.equal(done?.state, "completed");
    downloads.update(completedId, 999, 1000);
    const sticky = findDownload(await ops.execute("downloads", {}), completedId);
    assert.equal(sticky?.state, "completed", "a late progress event must not overwrite a terminal state");

    const deleted = (await ops.execute("downloads", { delete: completedId })) as Record<string, unknown>;
    assert.equal(deleted.deleted, true);
    assert.equal(existsSync(path), false);
    assert.equal(findDownload(await ops.execute("downloads", {}), completedId), null);

    const slowId = downloads.start("https://example.com/slow.bin", "slow.bin", 4000);
    await assert.rejects(() => ops.execute("downloads", { delete: slowId }), /in progress/);
    await ops.execute("downloads", { cancel: slowId });
    const canceled = findDownload(await ops.execute("downloads", {}), slowId);
    assert.equal(canceled?.state, "canceled");
    const removed = (await ops.execute("downloads", { delete: slowId })) as Record<string, unknown>;
    assert.equal(removed.deleted, false);
    assert.match(String(removed.error), /file not found/);
    assert.equal(findDownload(await ops.execute("downloads", {}), slowId), null);

    const keepId = downloads.start("https://example.com/keep.bin", "keep.bin", 100);
    const cleared = (await ops.execute("downloads", { clear: true })) as unknown;
    assert.equal(itemsOf(cleared).length, 1);
    assert.equal(findDownload(cleared, keepId)?.state, "progress");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
