import assert from "node:assert/strict";
import test from "node:test";
import { createSelectedTextAiActionCompletionRouter } from "../packages/desktop/src/main/selectedTextAiActionCompletionRouter.ts";

const requestId = "ac429b56-73ed-46db-a098-3f9a224f1121";

test("only the routed Host-owning renderer can complete its selected-text request", () => {
  const hostOwners = new Set([7, 9]);
  const router = createSelectedTextAiActionCompletionRouter((webContentsId) => hostOwners.has(webContentsId));
  const received: Array<string | null> = [];
  const release = router.register(requestId, 7, (result) => received.push(result));

  assert.ok(release);
  assert.equal(router.complete(11, { requestId, result: "forged" }), false);
  assert.equal(router.complete(9, { requestId, result: "other Host" }), false);
  assert.deepEqual(received, []);
  assert.equal(router.complete(7, { requestId, result: "rewritten text" }), true);
  assert.equal(router.complete(7, { requestId, result: "late result" }), false);
  assert.deepEqual(received, ["rewritten text"]);
  release();
});

test("the router rejects non-owner and duplicate registrations and ignores released requests", () => {
  const router = createSelectedTextAiActionCompletionRouter((webContentsId) => webContentsId === 7);
  const finish = () => undefined;
  assert.equal(router.register(requestId, 11, finish), null);
  const release = router.register(requestId, 7, finish);
  assert.ok(release);
  assert.equal(router.register(requestId, 7, finish), null);
  release();
  assert.equal(router.complete(7, { requestId, result: "after cancellation" }), false);
});

test("the router leaves the selection unchanged when its saved action changes in flight", () => {
  const router = createSelectedTextAiActionCompletionRouter((webContentsId) => webContentsId === 7);
  const received: Array<string | null> = [];
  let actionIsUnchanged = true;
  assert.ok(router.register(requestId, 7, (result) => received.push(result), () => actionIsUnchanged));

  actionIsUnchanged = false;
  assert.equal(router.complete(7, { requestId, result: "stale output" }), false);
  assert.deepEqual(received, [null]);
  assert.equal(router.complete(7, { requestId, result: "late output" }), false);
});
