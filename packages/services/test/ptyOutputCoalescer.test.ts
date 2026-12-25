// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit tests for the 2 ms / 64 KiB PTY output coalescer (specs/terminal-runtime-upgrades.md).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { IPty } from "node-pty";
import {
  PTY_COALESCE_FLUSH_DELAY_MS,
  PTY_COALESCE_MAX_BUFFERED_BYTES,
  createPtyOutputCoalescer,
} from "../src/terminal/ptyOutputCoalescer.js";
import { runTerminalHostServer } from "../src/terminal/terminalHost/terminalHostServer.js";
import { probeTerminalHost } from "../src/terminal/terminalHost/terminalHostClient.js";

function createFakeClock() {
  let nextId = 1;
  const timers = new Map<number, { callback: () => void; delayMs: number }>();
  return {
    setTimer(callback: () => void, delayMs: number): number {
      const id = nextId++;
      timers.set(id, { callback, delayMs });
      return id;
    },
    clearTimer(handle: unknown): void {
      timers.delete(handle as number);
    },
    pendingCount(): number {
      return timers.size;
    },
    pendingDelays(): number[] {
      return [...timers.values()].map((entry) => entry.delayMs);
    },
    fireAll(): void {
      const due = [...timers.entries()];
      timers.clear();
      for (const [, entry] of due) {
        entry.callback();
      }
    },
  };
}

test("coalesces multiple rapid chunks into a single frame on the 2 ms timer without resetting the deadline", () => {
  const clock = createFakeClock();
  const flushed: string[] = [];
  const coalescer = createPtyOutputCoalescer({
    onFlush: (data) => flushed.push(data),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  coalescer.push("line 1\r\n");
  assert.equal(flushed.length, 0);
  assert.equal(clock.pendingCount(), 1);
  assert.deepEqual(clock.pendingDelays(), [PTY_COALESCE_FLUSH_DELAY_MS]);

  coalescer.push("line 2\r\n");
  coalescer.push("line 3\r\n");
  // Fixed window: follow-up chunks share the first timer instead of resetting it.
  assert.equal(clock.pendingCount(), 1);
  assert.equal(flushed.length, 0);
  assert.equal(coalescer.bufferedBytes, Buffer.byteLength("line 1\r\nline 2\r\nline 3\r\n", "utf8"));

  clock.fireAll();
  assert.deepEqual(flushed, ["line 1\r\nline 2\r\nline 3\r\n"]);
  assert.equal(coalescer.bufferedBytes, 0);
  assert.equal(clock.pendingCount(), 0);
});

test("flushes immediately upon reaching the 64 KiB cap and cancels the pending timer", () => {
  const clock = createFakeClock();
  const flushed: string[] = [];
  const coalescer = createPtyOutputCoalescer({
    onFlush: (data) => flushed.push(data),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const halfCap = "a".repeat(PTY_COALESCE_MAX_BUFFERED_BYTES / 2);
  coalescer.push(halfCap);
  assert.equal(flushed.length, 0);
  assert.equal(clock.pendingCount(), 1);

  const secondHalf = "b".repeat(PTY_COALESCE_MAX_BUFFERED_BYTES / 2);
  coalescer.push(secondHalf);
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0], `${halfCap}${secondHalf}`);
  assert.equal(coalescer.bufferedBytes, 0);
  assert.equal(clock.pendingCount(), 0);

  // Oversized single chunk also flushes synchronously with zero buffering.
  const large = "x".repeat(PTY_COALESCE_MAX_BUFFERED_BYTES + 128);
  coalescer.push(large);
  assert.equal(flushed.length, 2);
  assert.equal(flushed[1], large);
  assert.equal(coalescer.bufferedBytes, 0);
  assert.equal(clock.pendingCount(), 0);
});

test("flushNow and dispose flush buffered tail immediately and dispose prevents future writes or timers", () => {
  const clock = createFakeClock();
  const flushed: string[] = [];
  const coalescer = createPtyOutputCoalescer({
    onFlush: (data) => flushed.push(data),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  coalescer.push("hello ");
  coalescer.push("world");
  coalescer.flushNow();
  assert.deepEqual(flushed, ["hello world"]);
  assert.equal(clock.pendingCount(), 0);

  // Second flushNow on an empty buffer is a no-op.
  coalescer.flushNow();
  assert.deepEqual(flushed, ["hello world"]);

  // Tail emitted right before PTY exit is flushed synchronously by dispose().
  coalescer.push("final exit line\r\n");
  assert.equal(clock.pendingCount(), 1);
  coalescer.dispose();
  assert.equal(coalescer.disposed, true);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(coalescer.bufferedBytes, 0);
  assert.deepEqual(flushed, ["hello world", "final exit line\r\n"]);

  // Subsequent pushes and double dispose are safely ignored.
  coalescer.push("ignored");
  coalescer.pushBytes(Buffer.from("ignored bytes"));
  coalescer.flushNow();
  coalescer.dispose();
  assert.deepEqual(flushed, ["hello world", "final exit line\r\n"]);
});

test("preserves exact ordering and UTF-8 multi-byte characters split across byte reads and flush boundaries", () => {
  const clock = createFakeClock();
  const flushed: string[] = [];
  const coalescer = createPtyOutputCoalescer({
    onFlush: (data) => flushed.push(data),
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const text = "prefix-🚀-中文-end\n";
  const encoded = Buffer.from(text, "utf8");
  // Split right inside the 4-byte emoji (🚀 = F0 9F 9A 80) and inside 3-byte CJK (中 = E4 B8 AD).
  const splitA = encoded.indexOf(0xf0) + 2;
  const splitB = encoded.indexOf(0xe4) + 1;

  coalescer.pushBytes(encoded.subarray(0, splitA));
  // Timer fires while the trailing two bytes of 🚀 have not arrived yet: must NOT emit U+FFFD.
  clock.fireAll();
  coalescer.pushBytes(encoded.subarray(splitA, splitB));
  coalescer.flushNow();
  coalescer.pushBytes(encoded.subarray(splitB));
  coalescer.dispose();

  const combined = flushed.join("");
  assert.equal(combined, text);
  assert.equal(combined.includes("\ufffd"), false);
});

test("preserves UTF-16 surrogate pairs split across string chunks and across the byte cap", () => {
  const clock = createFakeClock();
  const flushed: string[] = [];
  const coalescer = createPtyOutputCoalescer({
    onFlush: (data) => flushed.push(data),
    maxBufferedBytes: 16,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const rocket = "🚀";
  const high = rocket[0]!;
  const low = rocket[1]!;

  // 16 ASCII bytes hit the cap right before the trailing high surrogate; high stays held until low arrives.
  coalescer.push(`${"0123456789abcdef"}${high}`);
  assert.deepEqual(flushed, ["0123456789abcdef"]);
  assert.equal(clock.pendingCount(), 1);

  coalescer.push(`${low}-done`);
  clock.fireAll();
  assert.deepEqual(flushed, ["0123456789abcdef", "🚀-done"]);
  assert.equal(flushed.join(""), "0123456789abcdef🚀-done");
});

test("coalesces bursts with real 2 ms Node timers and preserves all output", async () => {
  const flushed: string[] = [];
  const coalescer = createPtyOutputCoalescer({
    onFlush: (data) => flushed.push(data),
  });

  const expectedParts: string[] = [];
  for (let i = 0; i < 50; i += 1) {
    const part = `chunk-${i}\n`;
    expectedParts.push(part);
    coalescer.push(part);
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
  coalescer.dispose();

  assert.equal(flushed.length, 1);
  assert.equal(flushed[0], expectedParts.join(""));
});

test("terminalHostServer coalesces rapid PTY bursts and flushes tail bytes before attach and exit", async (t) => {
  // Unix socket paths stay under macOS's 104-byte sun_path limit.
  const dir = await mkdtemp(join("/tmp", "orvlet-coalesce-host-"));
  let emitData: ((chunk: string) => void) | null = null;
  let emitExit: ((event: { exitCode: number }) => void) | null = null;

  const fakePty = {
    pid: 99_999,
    cols: 80,
    rows: 24,
    process: "mock-sh",
    handleFlowControl: false,
    onData(listener: (data: string) => void) {
      emitData = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number }) => void) {
      emitExit = listener;
      return { dispose: () => undefined };
    },
    resize: () => undefined,
    write: () => undefined,
    kill: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
    clear: () => undefined,
  } as unknown as IPty;

  const running = await runTerminalHostServer({
    dir,
    idleMs: 60_000,
    emptyExitMs: 60_000,
    loadPty: async () => ({ spawn: () => fakePty }) as never,
    exit: () => undefined,
  });
  assert.ok(running);
  t.after(async () => {
    await running.shutdown("test-end");
    await rm(dir, { recursive: true, force: true });
  });

  const owner = await probeTerminalHost(dir);
  const observer = await probeTerminalHost(dir);
  assert.ok(owner && observer);
  t.after(() => {
    owner.close();
    observer.close();
  });

  const ownerEvents: Array<{ type: "data"; data: string } | { type: "exit"; code: number }> = [];
  owner.onData((_id, data) => ownerEvents.push({ type: "data", data }));
  owner.onExit((_id, code) => ownerEvents.push({ type: "exit", code }));

  const created = await owner.create({
    workspaceKey: "/tmp/ws",
    cwd: "/tmp",
    cols: 80,
    rows: 24,
    shell: "/bin/sh",
    env: { TERM: "xterm-256color" },
  });
  assert.ok(emitData && emitExit);

  // 1. Burst of 25 synchronous PTY callbacks coalesces into one wire frame.
  const burstParts: string[] = [];
  for (let i = 0; i < 25; i += 1) {
    const part = `burst-${i};`;
    burstParts.push(part);
    emitData(part);
  }
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(ownerEvents.length, 1);
  assert.deepEqual(ownerEvents[0], { type: "data", data: burstParts.join("") });

  // 2. Observer attaching while bytes are buffered gets them in scrollback without duplicate live data.
  const observerLive: string[] = [];
  observer.onData((_id, data) => observerLive.push(data));
  emitData("pre-attach-");
  const observed = await observer.observe(created.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(observed.scrollback, `${burstParts.join("")}pre-attach-`);
  assert.deepEqual(observerLive, []);

  // 3. Tail bytes emitted immediately before PTY exit arrive strictly before the exit event.
  emitData("final-tail");
  emitExit({ exitCode: 0 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(ownerEvents.slice(-2), [
    { type: "data", data: "final-tail" },
    { type: "exit", code: 0 },
  ]);
  assert.deepEqual(observerLive, ["final-tail"]);
});
