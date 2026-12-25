// Row 2602: chat history saving survives repeatedly failing conversations.
// Part 1 below is the large-history check: a real SQLite session store writes and reads a history
// far larger than the default call stack could handle if a recursive walk or spread were used.
// Run with: pnpm exec tsx --test tests/chat-history-resilience.row2602.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import { SessionEventType } from "../apps/orvlet-cli/packages/contracts/src/events/session.events.ts";
import { persistMessage, persistPart } from "../apps/orvlet-cli/packages/core/src/runtime/methods/message-persistence.ts";
import { TranscriptWriteQueue } from "../apps/orvlet-cli/packages/core/src/runtime/methods/transcript-write-queue.ts";

const SESSION = "ses_row2602";

function runtimeWith(store: unknown, writes: TranscriptWriteQueue) {
  const events: Array<{ type: string; payload: any }> = [];
  const runtime: any = {
    sessionId: SESSION,
    config: {},
    sessionStore: store,
    transcriptWrites: writes,
    transcriptSaveState: undefined,
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: unknown) => void events.push(event as never),
    logger: { warn() {}, debug() {}, info() {} },
  };
  return { runtime, events };
}

const trace: any = { traceId: "t", turnId: "u" };
const message = (id: string): any => ({ id, sessionID: SESSION, role: "user", time: { created: 1_790_000_000_000 } });
const part = (messageID: string): any => ({ id: `prt_${messageID}`, messageID, sessionID: SESSION, type: "text", text: "row 2602", time: { created: 1_790_000_000_000 } });

function storeInTemp() {
  const directory = mkdtempSync(join(tmpdir(), "orvlet-row2602-"));
  const store = new SqliteSessionStore({ dbPath: join(directory, "db.sqlite") });
  return { directory, store };
}

test("a failing conversation keeps order, reports once and drains with backoff", async () => {
  const calls: string[] = [];
  const scheduled: Array<{ run: () => void; delayMs: number }> = [];
  const delays: number[] = [];
  let failuresLeft = 2;
  const store = {
    async saveMessage(row: { id: string }) {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("ENOSPC: no space left on device");
      }
      calls.push(`message:${row.id}`);
    },
    async savePart(row: { id: string }) {
      calls.push(`part:${row.id}`);
    },
  };
  const queue = new TranscriptWriteQueue({
    retryDelayMs: (attempt) => {
      const delay = Math.min(30_000, 500 * 2 ** attempt);
      delays.push(delay);
      return delay;
    },
    schedule: (run, delayMs) => {
      scheduled.push({ run, delayMs });
      return scheduled.length - 1;
    },
    cancel: () => {},
  });
  const { runtime, events } = runtimeWith(store, queue);

  await persistMessage.call(runtime, message("m1"), trace);
  await persistPart.call(runtime, part("m1"), trace);
  assert.equal(queue.pending, 2, "the message and its part are waiting in order");
  assert.equal(events.length, 1, "one sticky warning for the first failure");
  assert.equal(events[0]!.type, SessionEventType.TranscriptSaveChanged);
  assert.match(String(events[0]!.payload.reason), /ENOSPC/);

  const first = scheduled.shift()!;
  assert.equal(first.delayMs, 500, "the first retry waits half a second");
  first.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queue.pending, 2, "the still-failing write stays first");
  const second = scheduled.shift()!;
  assert.equal(second.delayMs, 1_000, "the next retry doubles the wait");
  second.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queue.pending, 0, "the backlog drained when the store recovered");
  assert.deepEqual(calls, ["message:m1", "part:prt_m1"], "the message lands before its part");
  assert.equal(events.length, 1, "a drain does not publish another state");
  assert.deepEqual(delays.slice(0, 2), [500, 1_000]);
});

test("one conversation's failing backlog does not block a newer conversation", async () => {
  const failedCalls: string[] = [];
  const healthyCalls: string[] = [];
  const stuck = new TranscriptWriteQueue({ schedule: () => 1, cancel: () => {} });
  const healthy = new TranscriptWriteQueue({ schedule: () => 1, cancel: () => {} });
  const failingStore = {
    async saveMessage(row: { id: string }) {
      failedCalls.push(row.id);
      throw new Error("disk full");
    },
  };
  const healthyStore = {
    async saveMessage(row: { id: string }) {
      healthyCalls.push(row.id);
    },
  };
  const first = runtimeWith(failingStore, stuck);
  const second = runtimeWith(healthyStore, healthy);
  await persistMessage.call(first.runtime, message("old"), trace);
  await persistMessage.call(second.runtime, message("new"), trace);
  assert.equal(stuck.pending, 1, "the old conversation keeps its unsaved message");
  assert.deepEqual(healthyCalls, ["new"], "the newer conversation saved immediately");
  assert.equal(healthy.pending, 0);
  assert.deepEqual(failedCalls, ["old"]);
});

test("a very large history saves and loads without a stack error", async () => {
  const { directory, store } = storeInTemp();
  try {
    await store.createSession({
      id: SESSION,
      projectID: "prj_row2602",
      slug: "row2602",
      directory,
      title: "Row 2602",
      version: "test",
    } as never);
    const count = 20_000;
    for (let index = 0; index < count; index += 1) {
      await store.saveMessage({
        id: `msg_${index}`,
        sessionID: SESSION,
        role: index % 2 === 0 ? "user" : "assistant",
        time: { created: 1_790_000_000_000 + index },
        agent: "orvlet-agent",
        system: [],
        tools: {},
      } as never);
      await store.savePart({
        id: `prt_${index}`,
        messageID: `msg_${index}`,
        sessionID: SESSION,
        type: "text",
        text: `message ${index}`,
        time: { start: 1_790_000_000_000 + index },
      } as never);
    }
    const loaded = await store.messages({ sessionID: SESSION });
    assert.equal(loaded.length, count, "every message loads");
    assert.equal(loaded.reduce((total, message) => total + message.parts.length, 0), count, "every part loads");
    assert.equal(loaded.at(-1)?.parts[0]?.type === "text" ? loaded.at(-1)?.parts[0]?.text : undefined, `message ${count - 1}`);
  } finally {
    await store.close?.();
    rmSync(directory, { recursive: true, force: true });
  }
});
