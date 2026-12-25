// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCiteMention, citeExcerpt, openCiteChip, parseCiteChipId } from "../src/lib/citeChip.js";
import { buildBringBackMarkdown } from "../src/lib/sideChatBringBack.js";
import { EDIT_FROM_HERE_MODES, checkpointBeforeMessage, editFromHereComposerInsert, editFromHereModes } from "../src/v4/editFromHere.js";

test("row 3138: a cite chip keeps its excerpt and parses back to its source", () => {
  const mention = buildCiteMention({ workspacePath: "/w s", sessionId: "task-1", rowId: 42, text: "  hello   wide world " });
  assert.equal(mention.label, "“hello wide world”");
  assert.equal(mention.markdown, "[“hello wide world”](task://task-1#row-42)");
  const parsed = parseCiteChipId(mention.id);
  assert.deepEqual(parsed, { workspacePath: "/w s", sessionId: "task-1", rowId: 42, excerpt: "hello wide world" });
  assert.equal(parseCiteChipId("task:1"), null);
  assert.equal(citeExcerpt("x".repeat(200)).length, 120);
  assert.equal(openCiteChip("nope"), false);
});

test("row 3199: bring back quotes the last exchanges and sends nothing itself", () => {
  const markdown = buildBringBackMarkdown(
    [
      { role: "user", text: "check the flake", at: 1 },
      { role: "assistant", text: "it races on startup", at: 2 },
    ],
    "Side chat",
  );
  assert.ok(markdown?.includes("Notes from a side chat"));
  assert.ok(markdown?.includes("> it races on startup"));
  assert.equal(buildBringBackMarkdown([], ""), null);
});

test("row 3136: edit-from-here targets the checkpoint before the message's turn", () => {
  const items = [
    { kind: "start", id: "start" },
    { kind: "turn", id: "t0", turnIndex: 0, preview: "first ask" },
    { kind: "turn", id: "t1", turnIndex: 1, preview: "second ask please" },
  ];
  assert.equal(checkpointBeforeMessage(items, "second ask please do it"), "t0");
  assert.equal(checkpointBeforeMessage(items, "first ask"), "start");
  assert.equal(checkpointBeforeMessage(items, "unknown"), null);
  assert.deepEqual(EDIT_FROM_HERE_MODES.map((mode) => mode.mode), ["conversation", "both"]);
});

test("row 3136: the message above a draft carries its attachments back to the composer", () => {
  const insert = editFromHereComposerInsert({
    sessionId: "s",
    rowId: 3,
    text: "look at this",
    attachments: [{ ref: "att-1", fileName: "shot.png", mime: "image/png", bytes: 12 }],
  });
  assert.equal(insert.markdown, "look at this");
  assert.equal(insert.placement, "prepend");
  assert.deepEqual(insert.attachments, [{ ref: "att-1", fileName: "shot.png", mime: "image/png", bytes: 12 }]);
  assert.equal(editFromHereComposerInsert({ sessionId: "s", rowId: 3, text: "plain" }).attachments, undefined);
});

test("row 3136: modes are filtered by rewind capability and worktree isolation", () => {
  const modes = (input: Parameters<typeof editFromHereModes>[0]) => editFromHereModes(input).map((mode) => mode.mode);
  // Provider cannot rewind: nothing is offered.
  assert.deepEqual(modes({ canRewindConversation: false, isolatedWorktree: true }), []);
  assert.deepEqual(modes({ canRewindConversation: false, isolatedWorktree: false }), []);
  // Main checkout (not an isolated worktree): conversation only.
  assert.deepEqual(modes({ canRewindConversation: true, isolatedWorktree: false }), ["conversation"]);
  // Isolated worktree: both modes.
  assert.deepEqual(modes({ canRewindConversation: true, isolatedWorktree: true }), ["conversation", "both"]);
  // Older host without the flag: a successful query is the capability.
  assert.deepEqual(modes({ isolatedWorktree: true }), ["conversation", "both"]);
  assert.deepEqual(modes({ isolatedWorktree: false }), ["conversation"]);
});
