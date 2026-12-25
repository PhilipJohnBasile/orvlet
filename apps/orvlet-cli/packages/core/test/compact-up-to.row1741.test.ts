// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/compact-up-to.row1741.test.ts
// "Summarize up to here" (specs/partial-compaction.md): the runtime history split at a chosen user
// message, and the `/compact --up-to=` runtime input.
import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeMessageEntry } from "../src/agent/message-history.ts";
import { selectCompactEntriesUpTo } from "../src/runtime/helpers/compact-up-to.ts";
import { formatCompactUpToCommand, parseCompactCommand, parseCompactUpToMessageId } from "../src/runtime/helpers/commands.ts";

const user = (text: string): RuntimeMessageEntry => ({ message: { role: "user", content: text }, metadata: { source: "real_user" } });
const assistant = (text: string): RuntimeMessageEntry => ({ message: { role: "assistant", content: text } });
const tool = (text: string): RuntimeMessageEntry => ({ message: { role: "tool", content: text, toolCallId: "c1", toolName: "Read" } });
const reminder = (text: string): RuntimeMessageEntry => ({ kind: "attachment", content: text, metadata: { source: "legacy_synthetic" } });
const texts = (entries: readonly RuntimeMessageEntry[]) =>
  entries.map((entry) => ("kind" in entry && entry.kind === "attachment" ? `att:${entry.content}` : String((entry as { message: { content: unknown } }).message.content)));

// U1 A1 tool A1b | U2 A2 | U3 A3: rounds [U1] [A1 tool] [A1b U2] [A2 U3] [A3].
const conversation = [user("U1"), assistant("A1"), tool("T1"), assistant("A1b"), user("U2"), assistant("A2"), user("U3"), assistant("A3")];

test("splitting at the second prompt summarizes the first turn and keeps the rest verbatim", () => {
  // U2 is in the round of A1b; two rounds come after it ([A2 U3], [A3]).
  const selection = selectCompactEntriesUpTo({ entries: conversation, roundsAfter: 2, userMessagesFromTarget: 1 })!;
  assert.deepEqual(texts(selection.entriesForSummary), ["U1", "A1", "T1", "A1b"]);
  assert.deepEqual(texts(selection.preservedEntries), ["U2", "A2", "U3", "A3"]);
  assert.equal(selection.groupsPreserved, 2);
});

test("splitting at the last prompt keeps only the last turn", () => {
  const selection = selectCompactEntriesUpTo({ entries: conversation, roundsAfter: 1, userMessagesFromTarget: 1 })!;
  assert.deepEqual(texts(selection.preservedEntries), ["U3", "A3"]);
  assert.deepEqual(texts(selection.entriesForSummary), ["U1", "A1", "T1", "A1b", "U2", "A2"]);
});

test("a prompt's attachments stay with it, and of two queued prompts the chosen one splits", () => {
  const queued = [user("U1"), assistant("A1"), user("Q1"), reminder("R"), user("Q2"), assistant("A2")];
  // The second of the two queued prompts: one user message from it to the end of its round.
  const second = selectCompactEntriesUpTo({ entries: queued, roundsAfter: 1, userMessagesFromTarget: 1 })!;
  assert.deepEqual(texts(second.preservedEntries), ["Q2", "A2"]);
  assert.deepEqual(texts(second.entriesForSummary), ["U1", "A1", "Q1", "att:R"]);
  // The first of them: two user messages from it; the reminder between them is kept with it.
  const first = selectCompactEntriesUpTo({ entries: queued, roundsAfter: 1, userMessagesFromTarget: 2 })!;
  assert.deepEqual(texts(first.preservedEntries), ["Q1", "att:R", "Q2", "A2"]);
});

test("a split that does not match the stored rounds, or leaves nothing to summarize, is refused", () => {
  assert.equal(selectCompactEntriesUpTo({ entries: conversation, roundsAfter: 9, userMessagesFromTarget: 1 }), null);
  assert.equal(selectCompactEntriesUpTo({ entries: conversation, roundsAfter: 2, userMessagesFromTarget: 3 }), null);
  assert.equal(selectCompactEntriesUpTo({ entries: [user("U1"), assistant("A1")], roundsAfter: 1, userMessagesFromTarget: 1 }), null);
});

test("the runtime input carries the message id and no instructions", () => {
  const command = formatCompactUpToCommand("msg_123");
  assert.equal(command, "/compact --up-to=msg_123");
  assert.equal(parseCompactUpToMessageId(command), "msg_123");
  assert.equal(parseCompactCommand(command), undefined, "the --up-to= token is not an instruction");
  assert.equal(parseCompactCommand(`${command} keep the file names`), "keep the file names");
  assert.equal(parseCompactUpToMessageId("/compact"), null);
  assert.equal(parseCompactUpToMessageId("/compact focus on --up-to=x"), null);
  assert.equal(parseCompactCommand("/compact"), undefined);
});
