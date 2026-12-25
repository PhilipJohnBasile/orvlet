// Run with: pnpm exec tsx --test sdk/node/test/turn-record-late-updates-row1763.test.ts
// Row 1763 (turn handles): a late update stamped with an ended turn's id never gives a new turn
// its id or its events, so `started()` and `result().turnId` name the same turn.
import assert from "node:assert/strict";
import test from "node:test";
import { TurnRecord } from "../src/turn-handle.ts";

const update = (turnId: string, text: string) =>
  ({
    sessionId: "s1",
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    _meta: { orvlet: { turnId } },
  }) as never;

test("a late update of an ended turn is not taken as the new turn's id or events", async () => {
  const record = new TurnRecord("s1", (turnId) => turnId === "turn_old");
  record.accept(update("turn_old", "late"));
  assert.equal(record.turnId, undefined);
  assert.equal(record.items.length, 0);
  record.accept(update("turn_new", "fresh"));
  assert.equal(await record.started(), "turn_new");
  assert.equal(record.items.length, 1);
});

test("without ended turns the first stamped update still names the turn", async () => {
  const record = new TurnRecord("s1");
  record.accept(update("turn_a", "one"));
  record.accept(update("turn_b", "stray"));
  assert.equal(await record.started(), "turn_a");
  assert.equal(record.items.length, 1);
});
