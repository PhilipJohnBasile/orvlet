// Local extractive summary of a background session (row 2776). No model and no network call.
import assert from "node:assert/strict";
import test from "node:test";
import { summarizeBackgroundSession } from "../src/background-session-summary.ts";

test("a session summary names the task, the latest answer and the message count", () => {
  const summary = summarizeBackgroundSession([
    { role: "user", text: "Review the release notes and list what changed." },
    { role: "assistant", text: "I read the notes." },
    { role: "assistant", text: "The notes list three changes: faster launch, new export and a fixed crash." },
  ]);
  assert.match(summary, /^Task: Review the release notes/u);
  assert.match(summary, /Latest: The notes list three changes/u);
  assert.match(summary, /Session: 3 messages \(1 from you, 2 from the agent\)\./u);
});

test("a long transcript is bounded and marks the cut", () => {
  const summary = summarizeBackgroundSession([
    { role: "user", text: "Task" },
    { role: "assistant", text: "word ".repeat(2_000) },
  ]);
  assert.ok(summary.length <= 1_200);
  assert.match(summary, /…/u);
});

test("an empty transcript still says how many messages it had", () => {
  assert.equal(summarizeBackgroundSession([]), "Session: 0 messages (0 from you, 0 from the agent).");
});
