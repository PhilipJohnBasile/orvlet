// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// specs/approval-reviewer.md: the prompt shows the reviewer's state in plain English, hard limits
// say why the reviewer never approves, and the timeline note carries the reviewer label and the
// undo hint, never "Approved once" or Full access.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { pendingInteractionSchema, toolCallRowSchema } from "@orvlet/shared/orvlet-protocol-v4";
import {
  ApprovalReviewerVerdict,
  ReviewerApprovalNote,
  ReviewerDenialNote,
  describeApprovalReviewerState,
} from "../src/ApprovalReviewerVerdict.js";

test("reviewer states read as plain English", () => {
  assert.equal(
    describeApprovalReviewerState({
      status: "recommendation",
      mode: "suggest",
      verdict: { decision: "approve", risk: "low", reason: "Reads a file." },
    }),
    "Reviewer recommends: Allow (low risk). Reads a file.",
  );
  assert.equal(
    describeApprovalReviewerState({
      status: "recommendation",
      mode: "auto_low_risk",
      verdict: { decision: "escalate", risk: "high", reason: "Deletes files." },
    }),
    "Reviewer recommends: Ask you (high risk). Deletes files.",
  );
  assert.equal(
    describeApprovalReviewerState({
      status: "escalated",
      mode: "auto_low_risk",
      cause: "hard_limit",
      category: "outside_workspace",
    }),
    "The reviewer never approves this: Changes outside the workspace.",
  );
  assert.match(
    describeApprovalReviewerState({ status: "escalated", mode: "suggest", cause: "timeout" }),
    /ran out of time, so you decide/,
  );
  assert.equal(
    describeApprovalReviewerState({ status: "paused" }),
    "Reviewer paused for this task.",
  );
});

test("automatic refusals and the denial limit remain distinct from user refusals", () => {
  const state = describeApprovalReviewerState({ status: "paused", cause: "denial_limit" });
  assert.match(state, /three refusals/);
  assert.match(describeApprovalReviewerState({ status: "reviewing", mode: "auto_review" }), /allow or refuse/);
  assert.match(describeApprovalReviewerState({ status: "recommendation", mode: "suggest", verdict: { decision: "deny", risk: "high", reason: "Keep the original." } }), /recommends: Refuse/);
  const note = renderToStaticMarkup(createElement(ReviewerDenialNote, { denial: { risk: "high", reason: "Keep the original.", paused: true } }));
  assert.match(note, /The action was not run/);
  assert.match(note, /Paused after three refusals/);
  assert.doesNotMatch(note, /Approved|Denied by user/);
});

test("the prompt offers a pause control and the timeline note the undo hint", () => {
  const prompt = renderToStaticMarkup(
    createElement(ApprovalReviewerVerdict, {
      state: { status: "reviewing", mode: "auto_low_risk" },
      onPause: () => undefined,
    }),
  );
  assert.match(prompt, /Pause reviewer for this task/);
  const note = renderToStaticMarkup(
    createElement(ReviewerApprovalNote, {
      approval: { risk: "low", reason: "Reads a file." },
      onPause: () => undefined,
    }),
  );
  assert.match(note, /Approved by reviewer \(low risk\): Reads a file\./);
  assert.match(note, /Pause the reviewer for this task/);
  assert.doesNotMatch(note, /Approved once|Full access/);
});

test("the snapshot carries reviewer state only on permission requests", () => {
  const base = {
    interactionId: "perm_1",
    anchorRowId: null,
    createdAt: 1,
    reviewer: { status: "paused" },
  };
  assert.equal(
    pendingInteractionSchema.safeParse({
      ...base,
      kind: "permission",
      payload: {
        kind: "permission",
        toolCallId: "call_1",
        toolName: "Bash",
        summary: "x",
        detail: {},
        options: [],
      },
    }).success,
    true,
  );
  assert.equal(
    pendingInteractionSchema.safeParse({
      ...base,
      kind: "userInput",
      payload: { kind: "userInput", prompt: "x", freeText: true },
    }).success,
    false,
  );
  const row = {
    rowId: 1,
    turnId: "turn_1",
    createdAt: 1,
    createdAtSeq: 1,
    kind: "toolCall",
    toolCallId: "call_1",
    toolName: "Bash",
    status: "running",
    inputText: "",
  };
  assert.equal(
    toolCallRowSchema.safeParse({
      ...row,
      reviewerApproval: { risk: "low", reason: "x", interactionId: "perm_1" },
    }).success,
    true,
  );
  assert.equal(
    toolCallRowSchema.safeParse({ ...row, reviewerApproval: { risk: "medium", reason: "x" } })
      .success,
    false,
    "only a low-risk verdict can be recorded as an approval",
  );
});
