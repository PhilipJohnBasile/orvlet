// Row 3134 (specs/session-auto-reconnect.md): what a resumed runtime restores, in what order, and
// whether it must hold it. Attachment and typed entries are restored, never narrowed to plain text.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInputRecord } from "@orvlet/contracts";
import {
  orderRestoredInputs,
  persistQueueHold,
  readQueueHold,
  restoredQueueHoldReason,
  SESSION_ENTRY_QUEUE_HOLD,
} from "../src/runtime/methods/queue-recovery-state.ts";
import { restorableBackgroundWake, restorableQueuedInput } from "../src/runtime/methods/steering-input-discard.ts";

const RUN_A = "11111111-1111-4111-8111-111111111111";
const RUN_B = "22222222-2222-4222-8222-222222222222";
const REF = { ref: "/tmp/notes.txt", fileName: "notes.txt", mime: "text/plain", bytes: 12 };

function record(
  kind: string,
  intent: Record<string, unknown>,
  payload: Record<string, unknown> = {},
): SessionInputRecord {
  const id = "queue_cmd-1";
  return {
    id,
    sessionID: "sess_1" as SessionInputRecord["sessionID"],
    kind,
    delivery: "queue",
    admittedSequence: 0,
    status: "admitted",
    time: { created: 1, updated: 1 },
    payload: {
      text: "Queued input",
      intent: { queueItemId: id, kind, sourceCommandId: "cmd-1", ...intent },
      conversationInputIntent: { attachments: (intent.attachmentRefs as unknown[] | undefined) ?? [] },
      ...payload,
    },
  } as SessionInputRecord;
}

test("a queued prompt with attachment references is restored with them", () => {
  const restored = restorableQueuedInput(record("sendText", { attachmentRefs: [REF] }));
  assert.ok(restored);
  assert.deepEqual((restored.intent as { attachmentRefs?: unknown }).attachmentRefs, [REF]);
  assert.equal(restored.attachments?.length, 1);
});

test("an attachment-only prompt is restored even though its text is empty", () => {
  const restored = restorableQueuedInput(record("sendText", { attachmentRefs: [REF] }, { text: "" }));
  assert.ok(restored);
  assert.equal(restored.text, "");
  assert.equal(restored.attachments?.length, 1, "admission needs them to accept empty text");
});

test("queued /goal and /compact entries are restored under their own kinds", () => {
  assert.equal(restorableQueuedInput(record("sendGoalCommand", {}, { text: "/goal Ship it" }))?.commandKind, "sendGoalCommand");
  assert.equal(restorableQueuedInput(record("compact", {}, { text: "/compact" }))?.commandKind, "compact");
});

test("a record that cannot be reproduced exactly stays discarded", () => {
  assert.equal(restorableQueuedInput(record("sendText", { attachmentRefs: [{ ref: "/tmp/a" }] })), null, "incomplete reference");
  assert.equal(
    restorableQueuedInput(record("sendText", { attachmentRefs: [REF] }, { conversationInputIntent: { attachments: [] } })),
    null,
    "the two attachment lists disagree",
  );
  assert.equal(restorableQueuedInput(record("compact", { kind: "sendText" })), null, "the kinds disagree");
  assert.equal(restorableQueuedInput(record("somethingElse", {})), null, "an unknown kind");
  assert.equal(restorableQueuedInput(record("sendText", {}, { toolDisallowlist: "Bash" })), null, "a malformed tool list");
});

test("a restored input keeps its tool disallowlist and its admitting run", () => {
  const restored = restorableQueuedInput(record("sendText", {}, { toolDisallowlist: ["Bash"], applicationRunId: RUN_A }));
  assert.deepEqual(restored?.toolDisallowlist, ["Bash"]);
  assert.equal(restored?.applicationRunId, RUN_A);
});

test("the hold decision separates reconnect from application restart and fails closed", () => {
  const decide = (currentRunId: string | undefined, restoredRunIds: Array<string | undefined>, durableHold: Parameters<typeof restoredQueueHoldReason>[0]["durableHold"] = null) =>
    restoredQueueHoldReason({ currentRunId, restoredRunIds, durableHold });
  assert.equal(decide(RUN_A, [RUN_A, RUN_A]), null, "same run: reconnect drains");
  assert.equal(decide(RUN_B, [RUN_A]), "manual", "new run: held");
  assert.equal(decide(RUN_B, [RUN_B, RUN_A]), "manual", "one input from an earlier run holds the queue");
  assert.equal(decide(RUN_A, [undefined]), "manual", "an unstamped record");
  assert.equal(decide(undefined, [undefined]), "manual", "no run known");
  assert.equal(decide(RUN_A, [RUN_A], { held: true, reason: "stopped" }), "stopped", "a saved hold wins, and keeps its reason");
  assert.equal(decide(RUN_A, [RUN_A], { held: false }), null, "a released hold does not hold");
  assert.equal(decide(RUN_B, [RUN_A], { held: false }), "manual", "a released hold does not cross a restart");
});

test("restored order follows the last reorder, then admission", () => {
  const inputs = ["a", "b", "c"].map((id) => ({ id }));
  const ids = (order: string[]) => orderRestoredInputs(inputs, order).map((input) => input.id);
  assert.deepEqual(ids([]), ["a", "b", "c"]);
  assert.deepEqual(ids(["c", "a", "b"]), ["c", "a", "b"]);
  assert.deepEqual(ids(["gone", "c", "c"]), ["c", "a", "b"], "drained and repeated ids are ignored");
});

test("an input admitted after a partial drain does not overtake an older one", () => {
  // Queue x, y, z, d reordered, three drained, then e admitted: e's queuePosition (1) is below d's (3).
  const remaining = [{ id: "d" }, { id: "e" }];
  assert.deepEqual(orderRestoredInputs(remaining, ["x", "y", "z", "d"]).map((input) => input.id), ["d", "e"]);
});

function memoryStore() {
  const entries = new Map<string, { type: string; data: unknown }>();
  return {
    entries,
    runtime: {
      sessionId: "sess_1",
      sessionStore: {
        saveSessionEntry: async (entry: { id: string; type: string; data: unknown }) => void entries.set(entry.id, entry),
        sessionEntries: async ({ type }: { type: string }) => [...entries.values()].filter((entry) => entry.type === type),
      },
    } as unknown as Parameters<typeof readQueueHold>[0],
  };
}

test("the hold survives through its session entry and a release overwrites it", async () => {
  const { entries, runtime } = memoryStore();
  assert.equal(await readQueueHold(runtime), null);
  await persistQueueHold(runtime, { held: true, reason: "stopped" });
  assert.deepEqual(await readQueueHold(runtime), { held: true, reason: "stopped" });
  await persistQueueHold(runtime, { held: false });
  assert.deepEqual(await readQueueHold(runtime), { held: false });
  assert.equal([...entries.values()].filter((entry) => entry.type === SESSION_ENTRY_QUEUE_HOLD).length, 1);
});

test("a pending child wake-up is restorable from its ledger record (row 3232)", () => {
  const wakeRecord = (payload: Record<string, unknown>, overrides: Partial<SessionInputRecord> = {}): SessionInputRecord =>
    ({
      id: "cmd_wake-1",
      sessionID: "sess_1",
      kind: "backgroundNotification",
      delivery: "queue",
      admittedSequence: 3,
      status: "admitted",
      time: { created: 1, updated: 1 },
      payload,
      ...overrides,
    }) as SessionInputRecord;
  assert.deepEqual(
    restorableBackgroundWake(wakeRecord({ text: "Child finished: PASS", taskId: "task-9" })),
    { text: "Child finished: PASS", taskId: "task-9" },
  );
  // A wake for a task the user stopped stays non-waking across the restore.
  assert.deepEqual(
    restorableBackgroundWake(wakeRecord({ text: "Stopped child", taskId: "task-9", wake: false })),
    { text: "Stopped child", taskId: "task-9", wake: false },
  );
  assert.equal(restorableBackgroundWake(wakeRecord({ text: "" })), null, "no text, nothing to deliver");
  assert.equal(restorableBackgroundWake(wakeRecord({ text: "x" }, { status: "promoted" })), null, "already delivered");
  assert.equal(restorableBackgroundWake(wakeRecord({ text: "x" }, { kind: "sendText" })), null, "not a wake");
  assert.equal(restorableBackgroundWake(wakeRecord({ text: "x", originMeta: "junk" })), null, "a malformed origin cannot be reproduced");
});

test("an unreadable hold counts as held", async () => {
  const runtime = {
    sessionId: "sess_1",
    sessionStore: { sessionEntries: async () => { throw new Error("locked"); } },
  } as unknown as Parameters<typeof readQueueHold>[0];
  assert.deepEqual(await readQueueHold(runtime), { held: true, reason: "manual" });
});
