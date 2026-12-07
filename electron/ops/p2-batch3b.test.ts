import assert from "node:assert/strict";
import test from "node:test";
import { createOps } from "./index.js";
import { silentLogger } from "../shared/logger.js";
import { FakeDriver } from "./testing/fake-driver.js";
import { MAX_RECORDS, SENT_QUEUE_MAX } from "./records.js";

function runtime(driver: FakeDriver) {
  return createOps({
    driver,
    logger: silentLogger,
    clock: () => 1000,
    defaultTimeoutMs: 2000,
  });
}

function hitDriver(): FakeDriver {
  return new FakeDriver({
    evaluate: () => ({
      selector: "#target",
      rect: [40, 40, 200, 100],
      tag: "div",
    }),
  });
}

test("click creates a draft record, note updates it, delete/clear only touch unsent", async () => {
  const ops = runtime(hitDriver());
  const first = (await ops.annotate.notify({ type: "click", x: 50, y: 50 })) as {
    record: { index: number; selector: string; note: string };
  };
  assert.equal(first.record.index, 1);
  assert.equal(first.record.selector, "#target");
  assert.equal(first.record.note, "");

  await ops.annotate.notify({ type: "click", x: 60, y: 60 });
  ops.records.setNote(1, "hello");
  assert.equal(ops.records.list({ includeImages: true })[0].note, "hello");

  const remaining = ops.records.remove(2);
  assert.deepEqual(remaining.map((record) => record.index), [1]);
  assert.throws(() => ops.records.remove(2), /record #2 not found/);

  ops.records.send();
  assert.throws(() => ops.records.remove(1), /record #1 already sent/);
  assert.equal(ops.records.clear(), 0);
});

test("record store caps at MAX_RECORDS and keeps indexes monotonic", () => {
  const ops = runtime(hitDriver());
  for (let index = 0; index < MAX_RECORDS + 2; index += 1) {
    ops.records.push({
      type: "annotate",
      url: "about:blank",
      selector: `#r${index}`,
      rect: [0, 0, 1, 1],
      note: "",
    });
  }
  const list = ops.records.list();
  assert.equal(list.length, MAX_RECORDS);
  assert.equal(list[0].index, 3);
  assert.equal(list[list.length - 1].index, MAX_RECORDS + 2);
});

test("deleting the tail record lets the next push reuse its index", () => {
  const ops = runtime(hitDriver());
  const push = (selector: string): number =>
    ops.records.push({ type: "annotate", url: "about:blank", selector, rect: [0, 0, 1, 1], note: "" }).record.index;
  assert.equal(push("#a"), 1);
  assert.equal(push("#b"), 2);
  // 删末尾：最后一条变成 #1，下一个 index 回到 2（复用被删的末尾号）。
  ops.records.remove(2);
  assert.equal(push("#c"), 2);
  assert.equal(push("#d"), 3);
  // 删中间：#3 仍是最后一条，下一个 index 为 4（不复用中间空号）。
  ops.records.remove(2);
  assert.equal(push("#e"), 4);
  assert.deepEqual(ops.records.list().map((record) => record.index), [1, 3, 4]);
});

test("send marks only unsent records and consume-sent drains only that batch", () => {
  const ops = runtime(hitDriver());
  const push = (selector: string): void => {
    ops.records.push({ type: "annotate", url: "about:blank", selector, rect: [0, 0, 1, 1], note: "" });
  };
  push("#a");
  push("#b");
  assert.equal(ops.records.send().count, 2);
  assert.equal(ops.records.send().count, 0);
  const first = ops.records.consumeSent();
  assert.deepEqual(first.map((record) => record.index), [1, 2]);
  assert.equal(first.every((record) => record.sent === true), true);

  push("#c");
  assert.equal(ops.records.send().count, 1);
  const second = ops.records.consumeSent();
  assert.deepEqual(second.map((record) => record.index), [3]);
  assert.equal(ops.records.consumeSent().length, 0);
  assert.equal(ops.records.unsent().length, 0);
  assert.equal(ops.records.list().length, 3);
});

test("sent queue caps at SENT_QUEUE_MAX and dedupes repeated indexes", () => {
  const ops = runtime(hitDriver());
  let next = 1;
  // 记录仓只有 200 条上限，分三批累计 600 条已发送记录才能触发 500 的队列上限。
  for (let round = 0; round < 3; round += 1) {
    for (let index = 0; index < MAX_RECORDS; index += 1) {
      ops.records.push({
        type: "annotate",
        url: "about:blank",
        selector: `#q${next}`,
        rect: [0, 0, 1, 1],
        note: "",
      });
      next += 1;
    }
    assert.equal(ops.records.send().count, MAX_RECORDS);
  }
  // 重复 send 不应重复入队。
  ops.records.send();
  const queued = ops.records.consumeSent();
  assert.equal(queued.length, SENT_QUEUE_MAX);
  assert.equal(queued[0].index, 101);
  assert.equal(queued[queued.length - 1].index, 600);
});

test("screenshot record keeps PNG base64 in memory and only exposes it on demand", async () => {
  const driver = new FakeDriver({ screenshot: () => new Uint8Array([137, 80, 78, 71]) });
  const ops = runtime(driver);
  const record = await ops.annotate.capture({ note: "shot" });
  assert.equal(record.type, "screenshot");
  assert.equal(record.note, "shot");
  assert.ok(record.image && record.image.startsWith("iVBOR"));
  const withoutImages = ops.records.list();
  assert.equal(withoutImages[0].hasImage, true);
  assert.equal(withoutImages[0].image, undefined);
  const withImages = ops.records.list({ includeImages: true });
  assert.equal(withImages[0].image, record.image);
});

test("annotate modes are mutually exclusive and panel commands map to view state", async () => {
  const ops = runtime(hitDriver());
  assert.deepEqual(ops.annotate.state(), { annotate: false, shot: false, panel_open: false });
  assert.equal(ops.annotate.toggleAnnotate(), true);
  assert.equal(ops.annotate.toggleShot(), true);
  assert.equal(ops.annotate.state().annotate, false);
  assert.equal(ops.annotate.state().shot, true);

  await ops.annotate.command("open");
  assert.equal(ops.annotate.state().panel_open, true);
  await ops.annotate.command("toggle");
  assert.equal(ops.annotate.state().panel_open, false);
  await assert.rejects(() => ops.annotate.command("nope"), /unknown panel command: nope/);

  const sent = (await ops.annotate.notify({ type: "right" })) as {
    state: { annotate: boolean; shot: boolean };
  };
  assert.equal(sent.state.annotate, false);
  assert.equal(sent.state.shot, false);
});

test("note-send / shot-save align with Ops semantics (crop image is written back)", async () => {
  const driver = new FakeDriver({
    evaluate: () => ({ selector: "#target", rect: [40, 40, 200, 100], tag: "div" }),
    screenshot: () => new Uint8Array([137, 80, 78, 71]),
  });
  const ops = runtime(driver);
  // 批注：note-send 先写备注再发送整批。
  await ops.annotate.notify({ type: "click", x: 10, y: 10 });
  const noteSend = (await ops.annotate.notify({ type: "note-send", text: "sent note" })) as { sent: number };
  assert.equal(noteSend.sent, 1);
  const annotateRecord = ops.records.list({ includeImages: true })[0];
  assert.equal(annotateRecord.note, "sent note");
  assert.equal(annotateRecord.sent, true);

  // 截图：shot-save 的裁剪图真正写回记录（不是只改备注）。
  const shot = await ops.annotate.capture({ note: "shot" });
  const crop = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const saved = (await ops.annotate.notify({ type: "shot-save", index: shot.index, note: "cropped", image: crop })) as {
    updated: boolean;
    imageUpdated: boolean;
  };
  assert.equal(saved.updated, true);
  assert.equal(saved.imageUpdated, true);
  const savedRecord = ops.records.list({ includeImages: true }).find((item) => item.index === shot.index);
  assert.equal(savedRecord?.note, "cropped");
  assert.equal(savedRecord?.image, crop);

  // 缺省 image（整图）不得清掉已存裁剪图。
  await ops.annotate.notify({ type: "shot-save", index: shot.index, note: "keep" });
  assert.equal(
    ops.records.list({ includeImages: true }).find((item) => item.index === shot.index)?.image,
    crop,
  );

  // shot-send 同样先写回备注+裁剪图，再发送。
  const shot2 = await ops.annotate.capture({ note: "" });
  const sentShot = (await ops.annotate.notify({
    type: "shot-send",
    index: shot2.index,
    note: "sent shot",
    image: crop,
  })) as { sent: number };
  assert.ok(sentShot.sent >= 1);
  const sentRecord = ops.records.list({ includeImages: true }).find((item) => item.index === shot2.index);
  assert.equal(sentRecord?.note, "sent shot");
  assert.equal(sentRecord?.image, crop);
  assert.equal(sentRecord?.sent, true);

  // 写回不存在的记录：明确报错，不静默吞掉。
  await assert.rejects(
    () => ops.annotate.notify({ type: "shot-save", index: 999, note: "x" }),
    /record #999 not found/,
  );
});
