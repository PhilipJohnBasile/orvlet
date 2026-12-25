// Run with: node_modules/.bin/tsx --test apps/orvlet-cli/packages/core/test/appControlTaskPending.row3176.test.ts
// Row 3176 (reading pending approvals and questions, specs/app-control-tools.md "Task-control tools"):
// the Host's task summaries carry `branch` and `pending`; this strict output schema must accept
// both — a rejected summary turns a working read into a failed tool call — and the model-facing
// lines must say who waits on what.
import assert from "node:assert/strict";
import test from "node:test";
import { AppControlOutputSchema } from "@orvlet/contracts";
import { formatAppControlModelContent } from "../src/tool/handlers/app-control-entry.js";

const waitingOutput = {
  status: "done",
  message: "2 task(s) in orvlet:",
  tasks: [
    { taskId: "a", title: "Fix login", pinned: false, archived: false, current: false, branch: "feature/login", pending: { kind: "permission", toolName: "Bash" } },
    { taskId: "q", title: "Draft notes", pinned: false, archived: false, current: false, pending: { kind: "userInput" } },
  ],
};

test("a summary with a branch and a pending interaction passes the strict output schema", () => {
  const parsed = AppControlOutputSchema.safeParse(waitingOutput);
  assert.equal(parsed.success, true, JSON.stringify(parsed.success ? {} : parsed.error.issues));
});

test("the model-facing lines name each wait, and a waiting-free task says nothing about waiting", () => {
  const content = formatAppControlModelContent(waitingOutput);
  assert.match(content, /Fix login .*waiting for approval of Bash/u);
  assert.match(content, /Draft notes .*waiting for the user's answer/u);
  assert.doesNotMatch(content, /Fix login .*answer/u, "the waits never mix tasks up");
});
