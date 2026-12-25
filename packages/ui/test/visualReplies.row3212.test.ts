// Row 3212: deleting a task drops the sandboxed pages its visual-reply cards handed to open tabs.
// Run with: cd packages/ui && ../../node_modules/.bin/tsx --test test/visualReplies.row3212.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  forgetVisualReplyPagesForTask,
  parseVisualReplyPage,
  recallVisualReplyPage,
  rememberVisualReplyPage,
} from "../src/lib/visualReplies.ts";

const page = parseVisualReplyPage({ status: "published", title: "Sales", html: "<p>42</p>" });
assert.ok(page);

test("row 3212: deleting a task forgets its pages and keeps another task's pages", () => {
  rememberVisualReplyPage("task-a", "call-1", page);
  rememberVisualReplyPage("task-a", "call-2", page);
  rememberVisualReplyPage("task-b", "call-1", page);
  assert.equal(recallVisualReplyPage("task-a", "call-1")?.title, "Sales");

  assert.equal(forgetVisualReplyPagesForTask("task-a"), 2);
  assert.equal(recallVisualReplyPage("task-a", "call-1"), null);
  assert.equal(recallVisualReplyPage("task-a", "call-2"), null);
  assert.equal(recallVisualReplyPage("task-b", "call-1")?.title, "Sales");
});

test("row 3212: forgetting is idempotent and a task id prefix does not match another id", () => {
  rememberVisualReplyPage("task", "call", page);
  rememberVisualReplyPage("task-2", "call", page);
  assert.equal(forgetVisualReplyPagesForTask("task"), 1);
  assert.equal(forgetVisualReplyPagesForTask("task"), 0);
  assert.equal(recallVisualReplyPage("task-2", "call")?.title, "Sales");
});
