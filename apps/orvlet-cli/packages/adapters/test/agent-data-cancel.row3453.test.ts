// Row 3453 (specs/agent-data.md, "Waiting for a locked file and cancelling"): a store call waits for a
// locked file asynchronously, stops at once when its signal aborts, gives up at the bounded busy limit, and a
// cancelled write leaves nothing. The lock is held by a second SQLite connection.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { bindAgentDataPort } from "@orvlet/contracts";
import { SqliteAgentDataStore, agentDataFileName } from "../src/storage/agent-data-store.js";

async function withLockedStore(
  busyTimeoutMs: number,
  body: (store: SqliteAgentDataStore, locker: DatabaseSync) => Promise<void>,
): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-row3453-agent-data-"));
  const root = join(base, "agent-data");
  const store = new SqliteAgentDataStore({ rootDir: root, busyTimeoutMs });
  try {
    await store.set("custom:a", "seed", 1);
    const locker = new DatabaseSync(join(root, agentDataFileName("custom:a")), { timeout: 0 });
    locker.exec("BEGIN IMMEDIATE");
    try {
      await body(store, locker);
    } finally {
      try {
        locker.exec("ROLLBACK");
      } catch {
        // Already released by the test.
      }
      locker.close();
    }
  } finally {
    store.close();
    await rm(base, { recursive: true, force: true });
  }
}

test("a waiting write stops when its signal aborts and leaves nothing", async () => {
  await withLockedStore(5_000, async (store) => {
    const controller = new AbortController();
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 10);
    const started = Date.now();
    const pending = store.set("custom:a", "blocked", { v: 1 }, { signal: controller.signal });
    setTimeout(() => controller.abort(new Error("Turn cancelled")), 300);
    await assert.rejects(pending, /Turn cancelled/u);
    clearInterval(ticker);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250 && elapsed < 1_500, `stopped soon after the abort (${elapsed} ms)`);
    assert.ok(ticks >= 15, `the event loop kept running while the call waited (${ticks} ticks)`);
  });
});

test("the wait is bounded by the busy limit", async () => {
  await withLockedStore(300, async (store) => {
    const started = Date.now();
    await assert.rejects(store.set("custom:a", "blocked", 1), /stayed locked for/u);
    assert.ok(Date.now() - started < 2_000);
  });
});

test("a write that waited completes once the lock is released; a cancelled one never appears", async () => {
  await withLockedStore(5_000, async (store, locker) => {
    const controller = new AbortController();
    const cancelled = store.set("custom:a", "cancelled", 1, { signal: controller.signal });
    const waited = store.set("custom:a", "waited", 2);
    setTimeout(() => controller.abort(), 100);
    setTimeout(() => locker.exec("ROLLBACK"), 250);
    await assert.rejects(cancelled);
    assert.equal((await waited).key, "waited");
    assert.equal(await store.get("custom:a", "cancelled"), undefined);
    assert.equal((await store.get("custom:a", "waited"))?.value, 2);
  });
});

test("the bound port carries the signal and interrupt closes the agent's handle; the next call reopens it", async () => {
  await withLockedStore(5_000, async (store, locker) => {
    const port = bindAgentDataPort(store, "custom:a");
    const controller = new AbortController();
    const pending = port.set("blocked", 1, { signal: controller.signal });
    setTimeout(() => {
      controller.abort(new Error("Stopped"));
      port.interrupt();
    }, 100);
    await assert.rejects(pending, /Stopped/u);
    locker.exec("ROLLBACK");
    assert.equal(await port.get("blocked"), undefined);
    assert.equal((await port.get("seed"))?.value, 1, "reopened after the interrupt");
  });
});

test("an already aborted signal does nothing", async () => {
  await withLockedStore(5_000, async (store) => {
    const controller = new AbortController();
    controller.abort(new Error("Already stopped"));
    await assert.rejects(store.get("custom:a", "seed", { signal: controller.signal }), /Already stopped/u);
    await assert.rejects(store.list("custom:a", { limit: 5, signal: controller.signal }), /Already stopped/u);
  });
});
