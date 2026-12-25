// Rows 1443 + 2555: which admitted inputs a resumed runtime restores instead of discarding. A
// never-promoted, text-only queue prompt is restored (held for worktree setup or an ordinary
// queued prompt, specs/session-auto-reconnect.md); every other admitted input keeps the existing
// "restart without queue" rule (specs/worktrees.md).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInputRecord } from "@orvlet/contracts";
import { restorableQueuedInput } from "../src/runtime/methods/steering-input-discard.ts";

function record(overrides: Partial<SessionInputRecord> & { payload?: Record<string, unknown> } = {}): SessionInputRecord {
  const id = overrides.id ?? "queue_cmd-1";
  return {
    id,
    sessionID: "sess_1" as SessionInputRecord["sessionID"],
    kind: "sendText",
    delivery: "queue",
    admittedSequence: 0,
    status: "admitted",
    time: { created: 1, updated: 1 },
    ...overrides,
    payload: {
      text: "First input",
      holdReason: "worktreeSetup",
      intent: { queueItemId: id, kind: "sendText", sourceCommandId: "cmd-1" },
      conversationInputIntent: { attachments: [] },
      ...overrides.payload,
    },
  } as SessionInputRecord;
}

test("a held, text-only, never-promoted queue input is restored with its original intent", () => {
  const held = restorableQueuedInput(record());
  assert.ok(held);
  assert.equal(held.text, "First input");
  assert.equal(held.commandKind, "sendText");
  assert.equal(held.holdReason, "worktreeSetup");
  assert.equal((held.intent as { queueItemId?: string }).queueItemId, "queue_cmd-1");
});

test("an ordinary queued prompt is restored after a runtime restart (row 2555)", () => {
  const queued = restorableQueuedInput(record({ payload: { holdReason: undefined } }));
  assert.ok(queued);
  assert.equal(queued.text, "First input");
  assert.equal(queued.holdReason, undefined);
  assert.equal(queued.intent.sourceCommandId, "cmd-1");
});

test("every other admitted input is still discarded on restart", () => {
  assert.equal(restorableQueuedInput(record({ delivery: "guide" })), null, "a guide (steer) input");
  assert.equal(restorableQueuedInput(record({ delivery: "startNow" })), null, "a start-now input");
  assert.equal(restorableQueuedInput(record({ status: "promoted" })), null, "already sent");
  assert.equal(restorableQueuedInput(record({ kind: "compact" })), null, "not a text prompt");
  assert.equal(
    restorableQueuedInput(record({ payload: { holdReason: "somethingElse" } })),
    null,
    "an unknown hold reason is not reproduced exactly",
  );
  assert.equal(
    restorableQueuedInput(record({ payload: { conversationInputIntent: { attachments: [{ id: "a" }] } } })),
    null,
    "attachment content is not durable, so it cannot be restored exactly",
  );
  assert.equal(
    restorableQueuedInput(record({ payload: { intent: { queueItemId: "queue_other", kind: "sendText" } } })),
    null,
    "an intent that names another queue item",
  );
  assert.equal(restorableQueuedInput(record({ payload: { text: "   " } })), null, "empty text");
});
