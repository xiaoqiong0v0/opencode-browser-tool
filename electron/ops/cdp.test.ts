import assert from "node:assert/strict";
import test from "node:test";
import { CommandBus } from "../driver/cdp.js";

type Listener = (...args: unknown[]) => void;

/** 最小 CDP 调试器替身：只实现 CommandBus 用到的接口。 */
class FakeCdp {
  attached = false;
  attachCount = 0;
  commands: Array<{ method: string; params: unknown }> = [];
  readonly listeners: Record<string, Set<Listener>> = { message: new Set(), detach: new Set() };
  handler: ((method: string, params: unknown) => Promise<unknown>) | null = null;

  attach(): void {
    this.attached = true;
    this.attachCount += 1;
  }

  isAttached(): boolean {
    return this.attached;
  }

  detach(): void {
    this.attached = false;
    for (const listener of this.listeners.detach) listener();
  }

  sendCommand(method: string, params: unknown): Promise<unknown> {
    this.commands.push({ method, params });
    return this.handler ? this.handler(method, params) : new Promise(() => {});
  }

  on(event: string, listener: Listener): void {
    this.listeners[event].add(listener);
  }

  removeListener(event: string, listener: Listener): void {
    this.listeners[event].delete(listener);
  }
}

function busWith(fake: FakeCdp, timeoutMs = 1000): CommandBus {
  return new CommandBus(fake as never, timeoutMs);
}

test("send times out and removes the pending command", async () => {
  const fake = new FakeCdp();
  const bus = busWith(fake, 20);
  bus.attach();
  await assert.rejects(() => bus.send("Test.timeout", {}), /timed out after 20ms/);
  assert.equal(fake.commands.length, 1);
});

test("aborted signal is checked before touching the CDP channel", async () => {
  const fake = new FakeCdp();
  const bus = busWith(fake);
  bus.attach();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => bus.send("Test.cancel", {}, { signal: controller.signal }), /canceled/);
  assert.equal(fake.commands.length, 0, "no command may be sent after the signal is already aborted");
});

test("aborting in flight rejects the caller", async () => {
  const fake = new FakeCdp();
  const bus = busWith(fake);
  bus.attach();
  const controller = new AbortController();
  const pending = bus.send("Test.inflight", {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(() => pending, /canceled/);
});

test("detach rejects every in-flight request instead of letting it time out", async () => {
  const fake = new FakeCdp();
  const bus = busWith(fake, 60_000);
  bus.attach();
  const first = bus.send("Test.first", { expression: "1" });
  const second = bus.send("Test.second", { url: "about:blank" });
  bus.detach();
  await assert.rejects(() => first, /CDP detached while waiting for Test.first/);
  await assert.rejects(() => second, /CDP detached while waiting for Test.second/);
  assert.equal(fake.attached, false);
});

test("repeated attach does not re-register listeners or attach twice", () => {
  const fake = new FakeCdp();
  const bus = busWith(fake);
  bus.attach();
  bus.attach();
  assert.equal(fake.attachCount, 1);
  assert.equal(fake.listeners.message.size, 1);
  assert.equal(fake.listeners.detach.size, 1);
});

test("attach refuses when DevTools already owns the debugger", () => {
  const fake = new FakeCdp();
  fake.attached = true;
  const bus = busWith(fake);
  assert.throws(() => bus.attach(), /DevTools 已占用调试器/);
  assert.equal(fake.attachCount, 0);
});
