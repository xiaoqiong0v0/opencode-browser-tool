import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOps, type OpsOptions } from "./index.js";
import { silentLogger } from "../shared/logger.js";
import { FakeDriver } from "./testing/fake-driver.js";

function runtime(driver: FakeDriver, dataDir?: string, options?: OpsOptions) {
  return createOps(
    {
      driver,
      logger: silentLogger,
      clock: () => 1000,
      defaultTimeoutMs: 2000,
      dataDir,
    },
    options,
  );
}

function withTempDir(run: (dir: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "bt-ops-p2b3a-"));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function noTempLeftovers(dir: string): void {
  const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
  assert.deepEqual(leftovers, [], `temporary files must not be left behind: ${leftovers.join(", ")}`);
}

test("resize clamps to the 360 minimum and rejects invalid dimensions", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  const data = (await ops.execute("resize", { width: 200, height: 300 })) as Record<string, unknown>;
  assert.equal(data.resized, true);
  assert.deepEqual(data.content, { w: 360, h: 360 });
  assert.deepEqual(data.window, { w: 360, h: 432 });
  assert.equal(data.clamped, true);

  const big = (await ops.execute("resize", { width: 800, height: 600 })) as Record<string, unknown>;
  assert.deepEqual(big.content, { w: 800, h: 600 });
  assert.equal(big.clamped, false);

  await assert.rejects(() => ops.execute("resize", { width: "abc", height: 400 }), /width must be a positive integer/);
  await assert.rejects(() => ops.execute("resize", { width: 800, height: -1 }), /height must be a positive integer/);
});

test("devtools maps actions and rejects unknown ones", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  const opened = (await ops.execute("devtools", { action: "open" })) as Record<string, unknown>;
  assert.equal(opened.open, true);
  assert.equal(opened.supported, true);
  const closed = (await ops.execute("devtools", { action: "close" })) as Record<string, unknown>;
  assert.equal(closed.open, false);
  // 重复 close 必须幂等，不能因为未打开而报错或产生重复状态。
  const closedAgain = (await ops.execute("devtools", { action: "close" })) as Record<string, unknown>;
  assert.equal(closedAgain.open, false);
  assert.equal(driver.callsOf("window.devtools").length, 3);
  await assert.rejects(() => ops.execute("devtools", { action: "nope" }), /unknown action: nope/);
});

test("show_notification requires a message and forwards message/type", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  const result = (await ops.execute("show-notification", { message: "hello", type: "info" })) as Record<string, unknown>;
  assert.equal(result.notified, true);
  const call = driver.callsOf("window.notice")[0];
  assert.deepEqual(call.args, { message: "hello", type: "info" });
  await assert.rejects(() => ops.execute("show-notification", {}), /message is required/);
});

test("set_device lists presets, applies a known device and rejects unknown names", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  const list = (await ops.execute("set-device", {})) as { devices: Array<Record<string, unknown>> };
  assert.ok(list.devices.length >= 2);
  assert.equal(list.devices[0].name, "iphone-13");

  const applied = (await ops.execute("set-device", { name: "iphone-13" })) as Record<string, unknown>;
  assert.equal(applied.device, "iphone-13");
  assert.equal(applied.width, 390);
  assert.equal(applied.height, 844);
  assert.equal(applied.ua, "iphone-ua");
  assert.equal(applied.uaReset, false);
  // ua=null 的预设走恢复默认路径，响应必须如实标记 uaReset。
  const reset = (await ops.execute("set-device", { name: "desktop-720p" })) as Record<string, unknown>;
  assert.equal(reset.uaReset, true);
  assert.equal(reset.ua, "(default)");
  await assert.rejects(() => ops.execute("set-device", { name: "no-such-device" }), /unknown device: no-such-device/);
});

test("custom_user_agent sets the UA and requires the flag", async () => {
  const driver = new FakeDriver();
  const ops = runtime(driver);
  const result = (await ops.execute("custom-user-agent", { userAgent: "UA-X" })) as Record<string, unknown>;
  assert.equal(result.set, true);
  assert.equal(driver.callsOf("media.setUserAgent")[0].args, "UA-X");
  await assert.rejects(() => ops.execute("custom-user-agent", {}), /userAgent is required/);
});

test(
  "fake_audio persists a startup config, compares full fields, and stop clears it",
  withTempDir(async (dir) => {
    const ops = runtime(new FakeDriver(), dir);
    const result = (await ops.execute("fake-audio", { kind: "tone", freq: 880 })) as Record<string, unknown>;
    assert.equal(result.requiresRestart, true);
    assert.equal(result.active, false);
    assert.match(String(result.message), /重启/);
    let config = JSON.parse(readFileSync(join(dir, "media", "config.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual((config.audio as Record<string, unknown>).kind, "tone");
    assert.equal((config.audio as Record<string, unknown>).freq, 880);
    noTempLeftovers(join(dir, "media"));

    // 只有全字段（含 freq/durMs）一致才算已生效。
    const activeOps = runtime(new FakeDriver(), dir, {
      media: { audio: { kind: "tone", freq: 880, durMs: 200 } },
    });
    const active = (await activeOps.execute("fake-audio", { kind: "tone", freq: 880, durMs: 200 })) as Record<string, unknown>;
    assert.equal(active.active, true);
    assert.equal(active.requiresRestart, false);
    const changed = (await activeOps.execute("fake-audio", { kind: "tone", freq: 660, durMs: 200 })) as Record<string, unknown>;
    assert.equal(changed.active, false);
    assert.equal(changed.requiresRestart, true);
    config = JSON.parse(readFileSync(join(dir, "media", "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal((config.audio as Record<string, unknown>).freq, 660);

    // data/loop 变化同样必须判定为未生效并持久化。
    const audioOps = runtime(new FakeDriver(), dir, {
      media: { audio: { kind: "audio", data: "AAAA", loop: true } },
    });
    const sameData = (await audioOps.execute("fake-audio", { kind: "audio", data: "AAAA", loop: true })) as Record<string, unknown>;
    assert.equal(sameData.active, true);
    const diffData = (await audioOps.execute("fake-audio", { kind: "audio", data: "BBBB", loop: true })) as Record<string, unknown>;
    assert.equal(diffData.active, false);
    assert.equal(diffData.requiresRestart, true);

    // stop 必须真正移除持久化开关，下次启动不再追加假设备。
    const stopped = (await audioOps.execute("fake-audio", { kind: "stop" })) as Record<string, unknown>;
    assert.equal(stopped.active, false);
    assert.equal(stopped.requiresRestart, true);
    config = JSON.parse(readFileSync(join(dir, "media", "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(config.audio, undefined);
    noTempLeftovers(join(dir, "media"));
    const fresh = (await runtime(new FakeDriver(), dir).execute("fake-audio", {
      kind: "tone",
      freq: 880,
    })) as Record<string, unknown>;
    assert.equal(fresh.active, false);
    assert.equal(fresh.requiresRestart, true);

    await assert.rejects(() => ops.execute("fake-audio", {}), /kind is required/);
    await assert.rejects(() => ops.execute("fake-audio", { kind: "audio" }), /data .* required/);
    await assert.rejects(() => ops.execute("fake-audio", { kind: "nope" }), /unknown kind/);
  }),
);

test(
  "fake_video persists a startup config, compares full fields, and stop clears it",
  withTempDir(async (dir) => {
    const ops = runtime(new FakeDriver(), dir);
    const result = (await ops.execute("fake-video", { kind: "video", url: "https://example.com/v.mp4" })) as Record<string, unknown>;
    assert.equal(result.requiresRestart, true);
    assert.equal(result.active, false);
    let config = JSON.parse(readFileSync(join(dir, "media", "config.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual((config.video as Record<string, unknown>).kind, "video");
    noTempLeftovers(join(dir, "media"));

    const activeOps = runtime(new FakeDriver(), dir, {
      media: { video: { kind: "video", url: "https://example.com/v.mp4", loop: true } },
    });
    const active = (await activeOps.execute("fake-video", {
      kind: "video",
      url: "https://example.com/v.mp4",
      loop: true,
    })) as Record<string, unknown>;
    assert.equal(active.active, true);
    assert.equal(active.requiresRestart, false);
    const changed = (await activeOps.execute("fake-video", {
      kind: "video",
      url: "https://example.com/other.mp4",
      loop: true,
    })) as Record<string, unknown>;
    assert.equal(changed.active, false);
    assert.equal(changed.requiresRestart, true);
    config = JSON.parse(readFileSync(join(dir, "media", "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal((config.video as Record<string, unknown>).url, "https://example.com/other.mp4");

    // image 的 data 变化也必须被识别。
    const imageOps = runtime(new FakeDriver(), dir, { media: { video: { kind: "image", data: "AAAA" } } });
    const sameImage = (await imageOps.execute("fake-video", { kind: "image", data: "AAAA" })) as Record<string, unknown>;
    assert.equal(sameImage.active, true);
    const diffImage = (await imageOps.execute("fake-video", { kind: "image", data: "BBBB" })) as Record<string, unknown>;
    assert.equal(diffImage.active, false);

    const stopped = (await imageOps.execute("fake-video", { kind: "stop" })) as Record<string, unknown>;
    assert.equal(stopped.active, false);
    assert.equal(stopped.requiresRestart, true);
    config = JSON.parse(readFileSync(join(dir, "media", "config.json"), "utf8")) as Record<string, unknown>;
    assert.equal(config.video, undefined);
    noTempLeftovers(join(dir, "media"));

    await assert.rejects(() => ops.execute("fake-video", { kind: "video" }), /url is required/);
    await assert.rejects(() => ops.execute("fake-video", { kind: "image" }), /data .* required/);
    await assert.rejects(() => ops.execute("fake-video", { kind: "nope" }), /unknown kind/);
  }),
);

test(
  "inject rules support add/list/test/remove/enable/disable with atomic writes",
  withTempDir(async (dir) => {
    const driver = new FakeDriver();
    const ops = runtime(driver, dir);
    const added = (await ops.execute("inject", {
      action: "add",
      match: "*example.com*",
      items: [{ kind: "text", code: "window.__injected = 1", name: "a.js" }],
    })) as { rule: Record<string, unknown>; rules: Array<Record<string, unknown>> };
    assert.equal(added.rule.id, "r1");
    assert.equal(added.rules.length, 1);

    const listed = (await ops.execute("inject", { action: "list" })) as { rules: Array<Record<string, unknown>> };
    assert.equal(listed.rules.length, 1);
    assert.equal(listed.rules[0].match, "*example.com*");

    const tested = (await ops.execute("inject", { url: "https://example.com/page" })) as Record<string, unknown>;
    assert.deepEqual(tested.matched, ["r1"]);
    assert.equal(tested.items, 1);

    const disabled = (await ops.execute("inject", { action: "disable", id: "r1" })) as { rules: Array<Record<string, unknown>> };
    assert.equal(disabled.rules[0].enabled, false);
    const testedDisabled = (await ops.execute("inject", { url: "https://example.com/page" })) as Record<string, unknown>;
    assert.deepEqual(testedDisabled.matched, []);

    const enabled = (await ops.execute("inject", { action: "enable", id: "r1" })) as { rules: Array<Record<string, unknown>> };
    assert.equal(enabled.rules[0].enabled, true);
    assert.equal(enabled.rules[0].failStreak, 0);

    const removed = (await ops.execute("inject", { action: "remove", id: "r1" })) as { rules: Array<Record<string, unknown>> };
    assert.equal(removed.rules.length, 0);
    await assert.rejects(() => ops.execute("inject", { action: "remove", id: "r1" }), /rule not found: r1/);
    await assert.rejects(() => ops.execute("inject", {}), /action is required/);
    noTempLeftovers(join(dir, "inject"));
  }),
);

test(
  "inject skips invalid regex rules and records the error",
  withTempDir(async (dir) => {
    const driver = new FakeDriver();
    const ops = runtime(driver, dir);
    await ops.execute("inject", {
      action: "add",
      match: "re:[",
      items: [{ kind: "text", code: "window.__bad = 1" }],
    });
    const tested = (await ops.execute("inject", { url: "https://example.com/page" })) as Record<string, unknown>;
    assert.deepEqual(tested.matched, []);
    const listed = (await ops.execute("inject", { action: "list" })) as { rules: Array<Record<string, unknown>> };
    assert.match(String(listed.rules[0].last.error), /invalid regex/);

    driver.pages.emitLoad(0, "https://example.com/page");
    await ops.inject.flush();
    assert.equal(driver.callsOf("inject.evaluate").length, 0);
    noTempLeftovers(join(dir, "inject"));
  }),
);

test(
  "inject tolerates malformed rule fields and defaults missing failStreak",
  withTempDir(async (dir) => {
    mkdirSync(join(dir, "inject"), { recursive: true });
    writeFileSync(
      join(dir, "inject", "rules.json"),
      JSON.stringify({
        version: 1,
        rules: [
          {
            id: "bad-match",
            match: 42,
            enabled: true,
            order: 0,
            items: [{ kind: "text", code: "window.__bad = 1" }],
            last: { ts: 0, ok: 0, failed: 0, error: "" },
          },
          {
            id: "no-streak",
            match: "*example.com*",
            enabled: true,
            order: 1,
            items: [{ kind: "text", code: "throw new Error('boom')" }],
            last: { ts: 0, ok: 0, failed: 0, error: "" },
            // 故意缺 failStreak：按 0 计，连续 3 次后才自动禁用。
          },
        ],
      }),
      "utf8",
    );
    const driver = new FakeDriver({
      injectEvaluate: async () => {
        throw new Error("boom");
      },
    });
    const ops = runtime(driver, dir);
    const tested = (await ops.execute("inject", { url: "https://example.com/page" })) as Record<string, unknown>;
    assert.deepEqual(tested.matched, ["no-streak"]);

    for (let index = 0; index < 3; index += 1) {
      driver.pages.emitLoad(0, "https://example.com/page");
      await ops.inject.flush();
    }
    const listed = (await ops.execute("inject", { action: "list" })) as { rules: Array<Record<string, unknown>> };
    const bad = listed.rules.find((rule) => rule.id === "bad-match");
    const noStreak = listed.rules.find((rule) => rule.id === "no-streak");
    assert.match(String(bad?.last.error), /match must be a string/);
    assert.equal(noStreak?.failStreak, 3);
    assert.equal(noStreak?.enabled, false);
    assert.equal(driver.callsOf("inject.evaluate").length, 3);
  }),
);

test(
  "inject runs matching rules by order with a 15s per-item budget",
  withTempDir(async (dir) => {
    const driver = new FakeDriver({ injectEvaluate: () => ({ ok: true }) });
    const ops = runtime(driver, dir);
    await ops.execute("inject", {
      action: "add",
      match: "*example.com*",
      order: 2,
      items: [{ kind: "text", code: "console.log('second')", name: "b.js" }],
    });
    await ops.execute("inject", {
      action: "add",
      match: "*example.com*",
      order: 1,
      items: [{ kind: "text", code: "console.log('first')", name: "a.js" }],
    });

    driver.pages.emitLoad(0, "https://example.com/page");
    await ops.inject.flush();

    const calls = driver.callsOf("inject.evaluate");
    assert.equal(calls.length, 2);
    assert.match(String((calls[0].args as Record<string, unknown>).script), /first/);
    assert.match(String((calls[1].args as Record<string, unknown>).script), /second/);
    const opts = (calls[0].args as Record<string, unknown>).opts as Record<string, unknown>;
    assert.equal(opts.timeoutMs, 15_000);
    // 每条 item 独立享受 15s 预算。
    const secondOpts = (calls[1].args as Record<string, unknown>).opts as Record<string, unknown>;
    assert.equal(secondOpts.timeoutMs, 15_000);

    const listed = (await ops.execute("inject", { action: "list" })) as { rules: Array<Record<string, unknown>> };
    assert.equal(listed.rules[0].last.ok, 1);
    assert.equal(listed.rules[1].last.ok, 1);
  }),
);

test(
  "inject dedupes concurrent loads for the same tab",
  withTempDir(async (dir) => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const driver = new FakeDriver({
      injectEvaluate: async () => {
        calls += 1;
        await gate;
        return { ok: true };
      },
    });
    const ops = runtime(driver, dir);
    await ops.execute("inject", {
      action: "add",
      match: "*example.com*",
      items: [{ kind: "text", code: "window.__once = 1" }],
    });

    driver.pages.emitLoad(0, "https://example.com/page");
    driver.pages.emitLoad(0, "https://example.com/page");
    release?.();
    await ops.inject.flush();
    assert.equal(calls, 1, "a second load while the batch is running must be skipped");
  }),
);

test(
  "inject counts failures and auto-disables after three consecutive failed runs",
  withTempDir(async (dir) => {
    const driver = new FakeDriver({
      injectEvaluate: async () => {
        throw new Error("eval timeout (budget 15000ms)");
      },
    });
    const ops = runtime(driver, dir);
    await ops.execute("inject", {
      action: "add",
      match: "*example.com*",
      items: [{ kind: "text", code: "throw new Error('boom')" }],
    });

    for (let index = 0; index < 3; index += 1) {
      driver.pages.emitLoad(0, "https://example.com/page");
      await ops.inject.flush();
    }

    const listed = (await ops.execute("inject", { action: "list" })) as { rules: Array<Record<string, unknown>> };
    const rule = listed.rules[0];
    assert.equal(rule.enabled, false);
    assert.equal(rule.failStreak, 3);
    assert.match(String(rule.last.error), /auto-disabled/);
    assert.match(String(rule.last.error), /eval timeout/);
  }),
);
