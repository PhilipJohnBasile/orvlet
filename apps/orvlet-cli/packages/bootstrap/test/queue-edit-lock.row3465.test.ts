import test from "node:test";
import assert from "node:assert/strict";
import { QUEUE_EDIT_LEASE_MS } from "../src/orvlet-protocol-v4/queue-edit-lock.ts";
import { queueFixture as fixture } from "./fixtures/queue-edit-runtime.ts";

const alice = { queueItemId: "q", editorId: "a", leaseId: "first", leaseProof: "nonce-a" };
const bob = { queueItemId: "q", editorId: "b", leaseId: "second", leaseProof: "nonce-b" };
const edit = ({ queueItemId, editorId, leaseId, leaseProof }: typeof alice) => ({
  queueItemId,
  editLock: { editorId, leaseId, leaseProof },
  newText: "Edited",
});

test("two editors contend in CommandInbox and only the winning lease can update the reserved queue item", async () => {
  const f = fixture();
  const initial = f.read();
  assert.deepEqual(
    await Promise.all([
      f.send("A", "lockQueueItemEdit", alice, "lock-a"),
      f.send("B", "lockQueueItemEdit", bob),
    ]),
    ["accepted", "stale"],
  );
  assert.equal(await f.send("A", "lockQueueItemEdit", alice, "lock-a"), "duplicate");
  assert.equal(f.read().items[0]?.editLock?.editorId, "a");
  assert.doesNotMatch(JSON.stringify(f.snapshots), /nonce-a/);
  const replay = { ...alice, leaseProof: bob.leaseProof };
  assert.equal(await f.send("A", "releaseQueueItemEdit", replay), "locked");
  assert.equal(await f.send("A", "editQueueItem", edit(replay)), "locked");
  assert.equal(await f.record.app.reserveQueueItem("q", "promotion"), false);
  assert.equal(await f.send("B", "lockQueueItemEdit", bob), "locked");
  assert.equal(
    await f.send("B", "lockQueueItemEdit", { ...bob, queueItemId: "compact" }),
    "locked",
  );
  assert.equal(await f.send("B", "editQueueItem", edit(bob)), "locked");
  assert.equal(await f.send("B", "editQueueItem", edit(alice)), "locked");
  assert.equal(await f.send("B", "releaseQueueItemEdit", alice), "locked");
  assert.equal(
    await f.send("B", "editQueueItem", { queueItemId: "q", newText: "legacy" }),
    "locked",
  );
  assert.equal(await f.send("B", "deleteQueueItem", { queueItemId: "q" }), "locked");
  assert.equal(
    await f.send("B", "reorderQueueItem", { queueItemId: "q", beforeQueueItemId: null }),
    "locked",
  );
  assert.equal(await f.send("B", "sendQueuedNow", { queueItemId: "q" }), "locked");
  assert.deepEqual(f.writes, []);
  assert.equal(await f.send("A", "editQueueItem", edit(alice)), "accepted");
  assert.equal(f.snapshots.at(-2)?.items[0]?.editLock?.leaseId, alice.leaseId);
  assert.equal(f.runtime.pendingInputReservations.size, 0);
  assert.deepEqual(f.writes, [{ sessionID: "session", updates: [{ id: "q", text: "Edited" }] }]);
  initial.items[0]!.text = "Edited";
  assert.deepEqual(JSON.parse(JSON.stringify(f.read())), JSON.parse(JSON.stringify(initial)));
  assert.equal(await f.send("B", "lockQueueItemEdit", bob), "accepted");
  assert.equal(await f.send("B", "releaseQueueItemEdit", bob), "accepted");
  assert.equal(f.read().items[0]?.text, "Edited");
});

test("expiry recovers from a failed append and stale releases and edits cannot settle a newer lease", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const f = fixture();
  assert.equal(await f.send("A", "lockQueueItemEdit", alice), "accepted");
  f.failNextRelease();
  t.mock.timers.tick(QUEUE_EDIT_LEASE_MS);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await f.send("A", "editQueueItem", edit(alice)), "locked");
  assert.equal(f.runtime.pendingInputReservations.size, 1);
  t.mock.timers.tick(1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runtime.pendingInputReservations.size, 0);
  assert.equal(f.read().items[0]?.dispatch.state, "queued");
  assert.deepEqual(f.notifications, ["queue_edit_released"]);
  const fresh = { ...alice, leaseId: "fresh" };
  assert.equal(await f.send("A", "lockQueueItemEdit", fresh), "accepted");
  assert.equal(await f.send("A", "releaseQueueItemEdit", alice), "locked");
  assert.equal(await f.send("A", "editQueueItem", edit(alice)), "locked");
  assert.equal(await f.send("A", "releaseQueueItemEdit", fresh), "accepted");
  assert.equal(f.read().items[0]?.text, "Original q");
  assert.deepEqual(f.writes, []);
});
