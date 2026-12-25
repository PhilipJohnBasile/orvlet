import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROMPT_STASH_STORAGE_KEY,
  STASH_ATTACHMENT_RETENTION_MS,
  addPromptStash,
  isStashAttachmentExpired,
  listPromptStashes,
  removePromptStash,
  stashPreview,
} from "../src/v4/composer/promptStashStore.js";

function memory() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
}

test("row 3137: several stashes survive in order and keep attachments by path", () => {
  const store = memory();
  addPromptStash({ text: "first draft", attachments: [{ localPath: "/a/one.png", filename: "one.png" }, { filename: "pasted.png" }] }, 1000, store);
  addPromptStash({ text: "second draft\nmore", attachments: [] }, 2000, store);
  const list = listPromptStashes(store);
  assert.deepEqual(list.map((entry) => entry.text), ["second draft\nmore", "first draft"]);
  assert.equal(list[1]!.attachments.length, 1);
  assert.equal(list[1]!.droppedAttachmentCount, 1);
  assert.equal(stashPreview(list[0]!), "second draft");
  // A fresh read from the same storage (a restart) returns the same stashes.
  assert.equal(listPromptStashes(store).length, 2);
  assert.ok(store.getItem(PROMPT_STASH_STORAGE_KEY));
});

test("row 3137: attachments expire after the retention period and an empty draft is not stashed", () => {
  const store = memory();
  const entry = addPromptStash({ text: "x", attachments: [{ localPath: "/a/f.txt", filename: "f.txt" }] }, 5000, store)!;
  const attachment = entry.attachments[0]!;
  assert.equal(isStashAttachmentExpired(attachment, 5000 + STASH_ATTACHMENT_RETENTION_MS - 1), false);
  assert.equal(isStashAttachmentExpired(attachment, 5000 + STASH_ATTACHMENT_RETENTION_MS), true);
  assert.equal(addPromptStash({ text: "   ", attachments: [] }, 6000, store), null);
  removePromptStash(entry.id, store);
  assert.equal(listPromptStashes(store).length, 0);
});

test("row 3137: corrupt storage reads as no stashes", () => {
  const store = memory();
  store.setItem(PROMPT_STASH_STORAGE_KEY, "{not json");
  assert.deepEqual(listPromptStashes(store), []);
});
