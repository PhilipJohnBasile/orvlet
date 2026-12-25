import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@orvlet/contracts";
import { persistMessage, persistPart } from "../src/runtime/methods/message-persistence.ts";

function fake(overrides: { sessionStore?: unknown; ephemeral?: boolean }) {
  const events: Array<{ type: string; payload: any }> = [];
  const runtime: any = {
    sessionId: "ses_1",
    config: { ephemeral: overrides.ephemeral },
    sessionStore: "sessionStore" in overrides ? overrides.sessionStore : undefined,
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: any) => void events.push(event),
    logger: { warn() {}, debug() {}, info() {} },
  };
  return { runtime, events };
}
const trace: any = { traceId: "t", turnId: "u" };
const message: any = { id: "m1", sessionID: "ses_1", role: "user" };
const part: any = { id: "p1", messageID: "m1", type: "text" };

const failingStore = {
  saveMessage: async () => { throw new Error("ENOSPC: no space left on device"); },
  savePart: async () => { throw new Error("ENOSPC: no space left on device"); },
};

test("a failing writer still fails the write and publishes one sticky failed state", async () => {
  const { runtime, events } = fake({ sessionStore: failingStore });
  await assert.rejects(() => persistMessage.call(runtime, message, trace), /ENOSPC/);
  await assert.rejects(() => persistPart.call(runtime, part, trace), /ENOSPC/);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, SessionEventType.TranscriptSaveChanged);
  assert.equal(events[0]!.payload.state, "failed");
  assert.match(events[0]!.payload.reason, /ENOSPC/);
  assert.equal(runtime.transcriptSaveState.state, "failed");
});

test("a later successful write does not clear the failed state", async () => {
  let fail = true;
  const store = { saveMessage: async () => { if (fail) throw new Error("disk full"); }, savePart: async () => undefined };
  const { runtime, events } = fake({ sessionStore: store });
  await assert.rejects(() => persistMessage.call(runtime, message, trace));
  fail = false;
  await persistMessage.call(runtime, message, trace);
  assert.equal(runtime.transcriptSaveState.state, "failed");
  assert.equal(events.length, 1);
});

test("no session store reports disabled once; a temporary chat reports nothing", async () => {
  const off = fake({});
  await persistMessage.call(off.runtime, message, trace);
  await persistPart.call(off.runtime, part, trace);
  assert.deepEqual(off.events.map((event) => event.payload.state), ["disabled"]);
  const temp = fake({ ephemeral: true });
  await persistMessage.call(temp.runtime, message, trace);
  assert.equal(temp.events.length, 0);
});

test("successful writes publish nothing", async () => {
  const { runtime, events } = fake({ sessionStore: { saveMessage: async () => undefined, savePart: async () => undefined } });
  await persistMessage.call(runtime, message, trace);
  assert.equal(events.length, 0);
});
