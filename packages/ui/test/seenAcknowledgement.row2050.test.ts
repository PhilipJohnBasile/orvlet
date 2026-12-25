import assert from "node:assert/strict";
import test from "node:test";
import { isResultSeen, nextUnreadMark } from "../src/lib/seenAcknowledgement.js";

const seen = { chatFocusedAndVisible: true, resultRowRendered: true, atLatestEdge: true, windowFocused: true };

test("every condition is required", () => {
  assert.equal(isResultSeen(seen), true);
  for (const key of Object.keys(seen) as (keyof typeof seen)[]) {
    assert.equal(isResultSeen({ ...seen, [key]: false }), false, key);
  }
});
test("automatic mark clears only when seen; unfocused window stays unread", () => {
  const mark = { unreadAt: 1, handMarked: false, visitEndedSinceMark: false };
  assert.deepEqual(nextUnreadMark(mark, { ...seen, windowFocused: false }), mark);
  assert.equal(nextUnreadMark(mark, seen), null);
});
test("hand-marked unread stays lit through the open visit, clears on the next visit", () => {
  const mark = { unreadAt: 1, handMarked: true, visitEndedSinceMark: false };
  assert.deepEqual(nextUnreadMark(mark, seen), mark);
  assert.equal(nextUnreadMark({ ...mark, visitEndedSinceMark: true }, seen), null);
  assert.equal(nextUnreadMark(null, seen), null);
});
