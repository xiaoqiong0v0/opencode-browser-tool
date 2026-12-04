// bt-shell 看门狗纯逻辑单测:决策阈值 / 附着与启动中跳过 / 命令环形缓冲
import test from "node:test";
import assert from "node:assert/strict";
import {
  COMMAND_HISTORY_LIMIT,
  COMMAND_SNAPSHOT_MAX_CHARS,
  COMMAND_SNAPSHOT_TOTAL_MAX_CHARS,
  decide,
  forgetCommands,
  formatLastCommands,
  getRecentCommands,
  recordCommand,
  REDACTED_PLACEHOLDER,
} from "../../dist/watchdog.js";

test("decide: 连续 1 次失败不动, 2 次判定回收", () => {
  assert.equal(decide(0, false, false), "wait");
  assert.equal(decide(1, false, false), "wait");
  assert.equal(decide(2, false, false), "kill");
  assert.equal(decide(5, false, false), "kill");
});

test("decide: 附着模式只告警不杀", () => {
  assert.equal(decide(1, true, false), "wait");
  assert.equal(decide(2, true, false), "warn");
});

test("decide: 启动中的会话一律跳过(即使已达阈值)", () => {
  assert.equal(decide(2, false, true), "wait");
  assert.equal(decide(9, true, true), "wait");
});

test("recordCommand: 环形缓冲只保留最近 8 条且按旧→新排序", () => {
  const sid = "ring-order";
  for (let i = 0; i < COMMAND_HISTORY_LIMIT + 2; i++) recordCommand(sid, `cmd-${i}`);
  const list = getRecentCommands(sid);
  assert.equal(list.length, COMMAND_HISTORY_LIMIT);
  assert.deepEqual(
    list.map((c) => c.text),
    Array.from({ length: COMMAND_HISTORY_LIMIT }, (_, i) => `cmd-${i + 2}`),
  );
  assert.ok(list.every((c) => typeof c.ts === "number" && c.ts > 0));
  for (let i = 1; i < list.length; i++) assert.ok(list[i].ts >= list[i - 1].ts);
});

test("recordCommand: 按 sid 隔离, 返回副本不影响内部缓冲", () => {
  recordCommand("ring-a", "a1");
  recordCommand("ring-b", "b1");
  assert.deepEqual(getRecentCommands("ring-a").map((c) => c.text), ["a1"]);
  const copy = getRecentCommands("ring-a");
  copy.push({ ts: Date.now(), text: "injected" });
  assert.deepEqual(getRecentCommands("ring-a").map((c) => c.text), ["a1"]);
});

test("forgetCommands: 清空指定 sid 的记录", () => {
  recordCommand("ring-forget", "x");
  forgetCommands("ring-forget");
  assert.deepEqual(getRecentCommands("ring-forget"), []);
});

test("getRecentCommands: 敏感参数只留参数名, 不含明文", () => {
  const sid = "redact-secret";
  recordCommand(sid, "fill --selector '#pwd' --value secret");
  recordCommand(sid, 'evaluate --script "await page.token(\'abc\')"');
  recordCommand(sid, "navigate --token=tok-123 --password hunter2 --url https://e.co");
  const [a, b, c] = getRecentCommands(sid).map((x) => x.text);
  assert.equal(a, `fill --selector '#pwd' --value ${REDACTED_PLACEHOLDER}`);
  assert.ok(!a.includes("secret"));
  assert.equal(b, `evaluate --script ${REDACTED_PLACEHOLDER}`);
  assert.ok(!b.includes("page.token"));
  assert.ok(!c.includes("tok-123") && !c.includes("hunter2"));
  assert.ok(c.includes(`--token=${REDACTED_PLACEHOLDER}`) && c.includes(`--password ${REDACTED_PLACEHOLDER}`));
  assert.ok(c.includes("https://e.co")); // 非敏感参数原样保留
});

test("getRecentCommands: 超长命令按单条上限截断", () => {
  const sid = "redact-long";
  const long = `evaluate --script ${"x".repeat(500)}`;
  recordCommand(sid, long);
  const [only] = getRecentCommands(sid);
  assert.ok(only.text.length <= COMMAND_SNAPSHOT_MAX_CHARS);
  assert.ok(only.text.startsWith(`evaluate --script ${REDACTED_PLACEHOLDER}`));
  assert.ok(!only.text.includes("x".repeat(100)));
});

test("formatLastCommands: 脱敏 + 单条/总量双截断, 空时返回 (none)", () => {
  assert.equal(formatLastCommands("redact-none"), "(none)");
  const sid = "redact-total";
  for (let i = 0; i < COMMAND_HISTORY_LIMIT; i++) {
    recordCommand(sid, `fill --value secret-${i} --selector "#s" ${"y".repeat(120)}`);
  }
  const joined = formatLastCommands(sid);
  assert.ok(joined.length <= COMMAND_SNAPSHOT_TOTAL_MAX_CHARS);
  assert.ok(!joined.includes("secret-"));
  assert.ok(!joined.includes("y".repeat(90)));
});
