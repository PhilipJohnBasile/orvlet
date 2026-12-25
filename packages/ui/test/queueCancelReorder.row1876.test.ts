// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/queueCancelReorder.row1876.test.ts
// Row 1876 (specs/queued-prompts.md, "Reorder, edit and cancel"): the drag target a drop resolves to, and
// when canceling a queued follow-up returns it to the composer.
import assert from "node:assert/strict";
import test from "node:test";
import type { QueueState } from "@orvlet/shared/orvlet-protocol-v4";
import { resolveV4QueueReorderAnchor } from "../src/v4/ConversationQueuePanel.js";
import { shouldReturnCanceledQueueItemToComposer } from "../src/v4/queuedComposerRestore.js";

const items = ["a", "b", "c", "d"].map((queueItemId) => ({ queueItemId })) as unknown as QueueState["items"];

test("dropping an item resolves to the item it must sit before (null for the end)", () => {
  assert.deepEqual(resolveV4QueueReorderAnchor(items, "d", "a"), { queueItemId: "d", beforeQueueItemId: "a" });
  assert.deepEqual(resolveV4QueueReorderAnchor(items, "c", "b"), { queueItemId: "c", beforeQueueItemId: "b" });
  assert.deepEqual(resolveV4QueueReorderAnchor(items, "a", "c"), { queueItemId: "a", beforeQueueItemId: "d" });
  assert.deepEqual(resolveV4QueueReorderAnchor(items, "a", "d"), { queueItemId: "a", beforeQueueItemId: null });
  assert.equal(resolveV4QueueReorderAnchor(items, "a", "a"), null);
  assert.equal(resolveV4QueueReorderAnchor(items, "a", "missing"), null);
});

test("canceling returns the follow-up to a free composer and only removes it beside a draft", () => {
  assert.equal(shouldReturnCanceledQueueItemToComposer({ hasContent: false, busy: false }), true);
  assert.equal(shouldReturnCanceledQueueItemToComposer({ hasContent: true, busy: false }), false);
  assert.equal(shouldReturnCanceledQueueItemToComposer({ hasContent: false, busy: true }), false);
});
