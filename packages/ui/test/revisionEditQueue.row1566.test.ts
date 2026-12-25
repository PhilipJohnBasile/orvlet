// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { createRevisionEditQueue } from "../src/design-canvas/revisionEditQueue.js";

type Doc = { rev: number; values: string[] };

/** A Host with optimistic revisions: an edit naming an older revision is refused. */
function host() {
  let doc: Doc = { rev: 1, values: [] };
  return {
    read: () => doc,
    external: (value: string) => (doc = { rev: doc.rev + 1, values: [...doc.values, value] }),
    edit: async (expectedRev: number, value: string): Promise<Doc | null> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (expectedRev !== doc.rev) return null;
      doc = { rev: doc.rev + 1, values: [...doc.values, value] };
      return doc;
    },
  };
}

test("quick successive edits in one window each name the revision the previous edit returned", async () => {
  const h = host();
  const shown: number[] = [];
  const queue = createRevisionEditQueue<Doc, string>((current, value) => h.edit(current.rev, value), (next) => shown.push(next.rev));
  queue.set(h.read());
  const results = await Promise.all(["title", "tempo", "key", "mode"].map((value) => queue.edit(value)));
  assert.deepEqual(results.map((doc) => doc?.rev), [2, 3, 4, 5]);
  assert.deepEqual(h.read().values, ["title", "tempo", "key", "mode"]);
  assert.deepEqual(shown, [2, 3, 4, 5]);
});

test("a change made elsewhere is still refused as stale, and later edits continue from what the window holds", async () => {
  const h = host();
  const queue = createRevisionEditQueue<Doc, string>((current, value) => h.edit(current.rev, value), () => {});
  queue.set(h.read());
  h.external("other window");
  assert.equal(await queue.edit("mine"), null, "the other window's change is not overwritten");
  assert.deepEqual(h.read().values, ["other window"]);
  queue.set(h.read());
  assert.equal((await queue.edit("after reload"))?.rev, 3);
});
