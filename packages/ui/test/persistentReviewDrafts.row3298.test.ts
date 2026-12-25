import assert from "node:assert/strict";
import test from "node:test";
import { testDom } from "./domGlobals.js";
import { createReviewDraftStore, reviewDraftKey } from "../src/git-action-menu/pullRequestReviewDraftStore.js";

test("reload restores the verdict, summary and staged targets only for this owner, repository, PR", () => {
  const storage = () => testDom.window.localStorage;
  const key = reviewDraftKey("/repo", "remote:a", 7, "abc");
  const draft = { head: "a".repeat(40), event: "APPROVE" as const, body: "Reviewed", drafts: [{ path: "a.ts", line: 2, side: "RIGHT" as const, body: "Prefer a name." }] };
  createReviewDraftStore(storage).update(key, draft);
  const store = createReviewDraftStore(storage);
  store.hydrate(key);
  assert.deepEqual(store.state.getState()[key], draft);
  for (const other of [reviewDraftKey("/repo", "remote:b", 7, "abc"), reviewDraftKey("/repo", "remote:a", 8, "abc"), reviewDraftKey("/repo", "remote:a", 7, "def")]) {
    store.hydrate(other);
    assert.equal(store.state.getState()[other], undefined);
  }
  const posted = store.state.getState()[key]!;
  store.update(key, { body: "New feedback", event: "REQUEST_CHANGES", drafts: [...posted.drafts, { ...draft.drafts[0]!, body: "Another comment" }] });
  store.submitted(key, posted);
  assert.deepEqual(store.state.getState()[key], { head: "a".repeat(40), event: "REQUEST_CHANGES", body: "New feedback", drafts: [{ ...draft.drafts[0], body: "Another comment" }] });
  storage().setItem(key, JSON.stringify({ ...draft, drafts: [{ path: "../bad" }] }));
  const fresh = createReviewDraftStore(storage);
  fresh.hydrate(key);
  assert.equal(fresh.state.getState()[key], undefined);
});

test("successful submission preserves a summary changed by another renderer before its storage event", () => {
  const storage = () => testDom.window.localStorage;
  const key = reviewDraftKey("/local", undefined, 27, "https://github.com/org/repo/pull/27");
  const first = createReviewDraftStore(storage);
  first.update(key, { head: "a".repeat(40), body: "First review" });
  const submitted = first.state.getState()[key]!;
  const second = createReviewDraftStore(storage);
  second.update(key, { body: "Follow up" });
  first.submitted(key, submitted);
  const reloaded = createReviewDraftStore(storage);
  reloaded.hydrate(key);
  assert.equal(reloaded.state.getState()[key]?.body, "Follow up");
});
