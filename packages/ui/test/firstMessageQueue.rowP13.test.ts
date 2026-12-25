// specs/ui-redesign.md "P1-3". Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/firstMessageQueue.rowP13.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { queueFirstMessage, resolveFirstMessageQueue } from "../src/v4/composer/firstMessageQueue.js";

test("a message is held while the model downloads and sent once when it is ready", () => {
  const queue = queueFirstMessage({ message: null }, "  What is a monad?  ", 1);
  assert.deepEqual(queue.message, { text: "What is a monad?", queuedAt: 1 });
  assert.equal(resolveFirstMessageQueue(queue, "downloading").action, "wait");
  const ready = resolveFirstMessageQueue(queue, "ready");
  assert.deepEqual([ready.action, ready.text, ready.queue.message], ["send", "What is a monad?", null]);
  assert.equal(resolveFirstMessageQueue(ready.queue, "ready").action, "none");
});

test("more messages join the held one; empty text is ignored", () => {
  const first = queueFirstMessage({ message: null }, "one", 1);
  const both = queueFirstMessage(first, "two", 2);
  assert.equal(both.message?.text, "one\n\ntwo");
  assert.equal(both.message?.queuedAt, 1);
  assert.equal(queueFirstMessage(both, "   ", 3), both);
});

test("a cancelled or failed download returns the text to the composer instead of losing it", () => {
  const queue = queueFirstMessage({ message: null }, "hello", 1);
  for (const phase of ["cancelled", "failed"] as const) {
    const result = resolveFirstMessageQueue(queue, phase);
    assert.deepEqual([result.action, result.text, result.queue.message], ["return-to-composer", "hello", null]);
  }
});
