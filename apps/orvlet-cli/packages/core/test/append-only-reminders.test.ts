// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/append-only-reminders.test.ts
// Per-turn reminders are append-only (specs/anthropic-5x-compatibility.md "Per-turn reminders"):
// when the every-turn instructions are added to the history again.
import assert from "node:assert/strict";
import test from "node:test";
import { systemReminderAttachmentEntry } from "../src/agent/message-history.ts";
import {
  ALWAYS_INSTRUCTIONS_REFRESH_TURNS,
  alwaysInstructionsEntryToAdd,
} from "../src/runtime/methods/always-instructions.ts";

const user = (text: string) => ({ message: { role: "user", content: text }, metadata: { source: "real_user" } }) as never;
const assistant = (text: string) => ({ message: { role: "assistant", content: text } }) as never;

function history(copyText: string, turnsAfterCopy: number) {
  const entries = [user("first"), systemReminderAttachmentEntry("always_instructions", copyText), assistant("ok")];
  for (let turn = 1; turn <= turnsAfterCopy; turn += 1) entries.push(user(`turn ${turn}`), assistant("ok"));
  return entries;
}

test("the first turn adds the instructions; none adds nothing", () => {
  assert.ok(alwaysInstructionsEntryToAdd([user("first")], "Be concise."));
  assert.equal(alwaysInstructionsEntryToAdd([user("first")], undefined), undefined);
});

test("an unchanged copy is kept until it is several user turns old", () => {
  assert.equal(alwaysInstructionsEntryToAdd(history("Be concise.", ALWAYS_INSTRUCTIONS_REFRESH_TURNS - 1), "Be concise."), undefined);
  assert.ok(alwaysInstructionsEntryToAdd(history("Be concise.", ALWAYS_INSTRUCTIONS_REFRESH_TURNS), "Be concise."));
});

test("changed text, or a copy compaction or a rewind removed, adds a new copy", () => {
  assert.ok(alwaysInstructionsEntryToAdd(history("Be concise.", 1), "Be thorough."));
  assert.ok(alwaysInstructionsEntryToAdd([user("summary"), assistant("ok"), user("next")], "Be concise."));
});
