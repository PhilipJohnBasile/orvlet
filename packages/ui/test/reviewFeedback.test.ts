// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/reviewFeedback.test.ts
// Renderer side of review feedback (specs/review-feedback.md), editable plans
// (specs/plan-approval.md) and the approval scope editor (specs/tool-approvals.md).
import assert from "node:assert/strict";
import test from "node:test";
import { reviewCommentAnchorSchema, type OrvletPermissionOption, type ReviewComment } from "@orvlet/shared";
import {
  REVIEW_FEEDBACK_HEADER,
  buildReviewFeedbackMessage,
  existingReviewChat,
  groupCommentsForDelivery,
  isReviewCommentReadOnly,
  reviewChatTitle,
  reviewAnchorLabel,
  selectCommentsToSend,
  summarizeReviewDelivery,
  summarizeReviewFiles,
  visibleReviewFiles,
} from "../src/lib/reviewComments.js";
import { describeSteerRejection } from "../src/lib/diffCommentSteer.js";
import { parsePromptCodeComments } from "../src/lib/codeCommentContext.js";
import {
  approvalScopeAnswerContent,
  canOfferScopeEditor,
  collectRecentToolInputs,
  defaultScopePattern,
  findProjectRuleOption,
} from "../src/lib/approvalScope.js";
import { buildEditedPlan, matchStepStatuses, moveStep, removeStep } from "../src/lib/planSteps.js";
import { clearPlanComments, getPlanEdit, planCommentsKey, setPlanEdit, withPlanEdit } from "../src/lib/planComments.js";
import { withPendingPlanComments } from "../src/v4/PlanApprovalCommentsBar.js";
import { parseReviewSlashCommand } from "../src/review/useReviewSlashCommands.js";
import { parseMinChangedLines } from "../src/settings/ArtifactReviewPolicyRow.js";

function comment(id: string, anchor: ReviewComment["anchor"], extra: Partial<ReviewComment> = {}): ReviewComment {
  return { id, anchor, body: `Comment ${id}`, status: "open", createdAt: 1, updatedAt: 1, ...extra };
}

const COMMENTS: ReviewComment[] = [
  comment("a", { kind: "artifact", path: "docs/report.md", quote: "Q3 revenue\nrose" }),
  comment("d", { kind: "diff", path: "src/a.ts", startLine: 12, endLine: 10, side: "deletions", code: "old();" }),
  comment("p", { kind: "plan", toolCallId: "call_1", quote: "Add the parser" }),
  comment("c", { kind: "code", path: "src/b.ts", startLine: 4, endLine: 4, code: "const b = 2;" }),
  comment("w", { kind: "artifact", path: "page.html", quote: "" }),
];

test("the feedback message lists artifact and plan notes, then the code comment block last", () => {
  const message = buildReviewFeedbackMessage(COMMENTS, { workspacePath: "/repo" });
  assert.ok(message.startsWith(REVIEW_FEEDBACK_HEADER));
  const textAt = message.indexOf("# Artifact and plan comments:");
  const codeAt = message.indexOf("# Code comments:");
  assert.ok(textAt > 0 && codeAt > textAt, message);
  assert.match(message, /## Note 1\nArtifact: docs\/report\.md\nQuote:\n> Q3 revenue\n> rose\nComment:\nComment a/);
  assert.match(message, /## Note 2\nPlan\nQuote:\n> Add the parser/);
  assert.match(message, /## Note 3\nArtifact: page\.html\nQuote: \(the whole artifact\)/);
  assert.match(message, /File: src\/a\.ts\nSide: R\nLines: 10-12/);
  assert.match(message, /These lines were removed/);
  // The transcript renders the trailing code comment block as cards and keeps the notes visible.
  const parsed = parsePromptCodeComments(message, { workspacePath: "/repo" });
  assert.equal(parsed.codeCommentAttachments.length, 2);
  assert.match(parsed.visibleContent, /# Artifact and plan comments:[\s\S]*Note 3/);
});

test("a send takes open comments, unsent ones unless asked for all open", () => {
  const list = [
    comment("1", COMMENTS[0]!.anchor),
    comment("2", COMMENTS[0]!.anchor, { sentAt: 5 }),
    comment("3", COMMENTS[0]!.anchor, { status: "resolved" }),
  ];
  assert.deepEqual(selectCommentsToSend(list, "unsent").map((c) => c.id), ["1"]);
  assert.deepEqual(selectCommentsToSend(list, "allOpen").map((c) => c.id), ["1", "2"]);
  assert.equal(reviewAnchorLabel(COMMENTS[1]!.anchor), "src/a.ts:10-12 (removed lines)");
  assert.equal(reviewAnchorLabel(COMMENTS[4]!.anchor), "page.html (whole artifact)");
});

test("/codesearch and /comments parse; other text does not", () => {
  assert.deepEqual(parseReviewSlashCommand("/codesearch  parseConfig( "), { name: "codesearch", query: "parseConfig(" });
  assert.deepEqual(parseReviewSlashCommand("/codesearch"), { name: "codesearch", query: "" });
  assert.deepEqual(parseReviewSlashCommand("/comments"), { name: "comments" });
  assert.equal(parseReviewSlashCommand("/comments now"), null);
  assert.equal(parseReviewSlashCommand("/codesearcher x"), null);
  assert.equal(parseReviewSlashCommand("codesearch x"), null);
});

const projectRule: OrvletPermissionOption = {
  optionId: "allowAlways",
  kind: "allowAlways",
  name: "Always allow in this project",
  response: {
    decision: "allow",
    permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] }],
  },
};
const secretRule: OrvletPermissionOption = { ...projectRule, name: "Always allow reading this file in this project" };
const sessionRule: OrvletPermissionOption = { optionId: "allowSession", kind: "allowAlways", name: "Always allow in this session", response: { decision: "allow" } };

test("the scope editor is offered only for the generic project rule of editable tools", () => {
  assert.equal(findProjectRuleOption([sessionRule, projectRule]), projectRule);
  assert.equal(defaultScopePattern(projectRule), "npm test:*");
  assert.equal(canOfferScopeEditor({ toolName: "Bash", options: [projectRule] }), true);
  assert.equal(canOfferScopeEditor({ toolName: "Read", options: [secretRule] }), false, "secret-file prompt");
  assert.equal(canOfferScopeEditor({ toolName: "Bash", options: [sessionRule] }), false, "session-only");
  assert.equal(canOfferScopeEditor({ toolName: "mcp__x__y", options: [projectRule] }), false);
  assert.equal(canOfferScopeEditor({ toolName: "Bash", options: [projectRule], origin: { kind: "subagent" } }), false);
  assert.deepEqual(approvalScopeAnswerContent("npm test *"), { approvalScope: { ruleContent: "npm test *" } });
});

test("recent calls: same tool, newest first, current call and duplicates left out", () => {
  const rows = [
    { kind: "toolCall", toolName: "Bash", toolCallId: "1", input: { command: "npm test -- a" } },
    { kind: "message" },
    { kind: "toolCall", toolName: "Read", toolCallId: "2", input: { file_path: "a" } },
    { kind: "toolCall", toolName: "Bash", toolCallId: "3", input: { command: "npm run lint" } },
    { kind: "toolCall", toolName: "Bash", toolCallId: "4", input: { command: "npm test -- a" } },
    { kind: "toolCall", toolName: "Bash", toolCallId: "5", input: { command: "npm test -- current" } },
  ];
  assert.deepEqual(collectRecentToolInputs(rows, "Bash", "5"), [{ command: "npm test -- a" }, { command: "npm run lint" }]);
  assert.equal(collectRecentToolInputs(rows, "Bash", "5", 1).length, 1);
});

test("step editor model and the step checkboxes", () => {
  assert.deepEqual(moveStep(["a", "b", "c"], 0, 1), ["b", "a", "c"]);
  assert.deepEqual(moveStep(["a", "b"], 0, -1), ["a", "b"]);
  assert.deepEqual(removeStep(["a", "b"], 0), ["b"]);
  const plan = "# Plan\n\n- [ ] Parse\n- [ ] Test\n";
  assert.equal(buildEditedPlan(plan, ["Parse", "Test"]), null, "no change, no edit");
  assert.equal(buildEditedPlan(plan, ["Parse", "Fixtures", "Test"]), "# Plan\n\n- [ ] Parse\n- [ ] Fixtures\n- [ ] Test\n");
  assert.deepEqual(
    matchStepStatuses(["Parse", "Fixtures", "Test"], [
      { content: "parse", status: "completed" },
      { content: "Something else", status: "inProgress" },
    ]),
    [
      { text: "Parse", status: "completed" },
      { text: "Fixtures", status: "inProgress" },
      { text: "Test", status: "pending" },
    ],
  );
});

test("an accepted plan answer carries the edited plan; clearing drops it", () => {
  const key = planCommentsKey("task", "call_1");
  setPlanEdit(key, "- [ ] Edited");
  assert.deepEqual(withPendingPlanComments(key, "accept", { answer: "approve" }), { answer: "approve", editedPlan: "- [ ] Edited" });
  assert.deepEqual(withPendingPlanComments(key, "decline", undefined), undefined);
  assert.deepEqual(withPlanEdit({ answer: "revise" }, null), { answer: "revise" });
  clearPlanComments(key);
  assert.equal(getPlanEdit(key), null);
});

test("the review policy lines field accepts whole numbers in range", () => {
  assert.equal(parseMinChangedLines("50"), 50);
  assert.equal(parseMinChangedLines(" 1 "), 1);
  assert.equal(parseMinChangedLines("0"), null);
  assert.equal(parseMinChangedLines("1.5"), null);
  assert.equal(parseMinChangedLines("100001"), null);
  assert.equal(parseMinChangedLines("abc"), null);
});

test("a delivery is summarized from the message itself and sent comments are read-only (row 2056)", () => {
  const code = [
    comment("x", { kind: "code", path: "src/file.ts", startLine: 1, endLine: 1, code: "a" }),
    comment("y", { kind: "code", path: "src/file.ts", startLine: 3, endLine: 3, code: "b" }),
    comment("z", { kind: "diff", path: "src/file.ts", startLine: 5, endLine: 5, side: "additions", code: "c" }),
  ];
  const message = buildReviewFeedbackMessage(code, { workspacePath: "/repo" });
  assert.equal(summarizeReviewDelivery(message), "Sent 3 review comments on file.ts");
  assert.equal(summarizeReviewDelivery("hello"), null);
  assert.equal(isReviewCommentReadOnly(comment("a", COMMENTS[0]!.anchor, { sentAt: 4 })), true);
  assert.equal(isReviewCommentReadOnly(comment("a", COMMENTS[0]!.anchor)), false);
});

test("a refused send says why (row 2057)", () => {
  assert.equal(describeSteerRejection({ status: "rejected", message: "No model is selected." }), "No model is selected.");
  assert.match(describeSteerRejection({ status: "rejected", reasonCode: "guard.noCredentials" }), /No credentials/);
  assert.match(describeSteerRejection({ status: "rejected", reasonCode: "guard.detachedChat" }), /detached/);
  assert.match(describeSteerRejection({ status: "failed", reasonCode: "x.y" }), /\(x\.y\)/);
  assert.equal(describeSteerRejection({ status: "failed" }), "The task did not accept the message.");
});

test("a file's review flag is draft while an unsent comment is open, sent once only sent ones remain (row 2108)", () => {
  const code = (id: string, path: string, extra: Partial<ReviewComment> = {}) =>
    comment(id, { kind: "code", path, startLine: 1, endLine: 1, code: "x" }, extra);
  const files = summarizeReviewFiles([
    code("1", "a.ts"),
    code("2", "a.ts", { sentAt: 3 }),
    code("3", "b.ts", { sentAt: 3 }),
    code("4", "c.ts", { status: "resolved", sentAt: 3 }),
    comment("p", { kind: "plan", toolCallId: "t", quote: "q" }),
  ]);
  assert.deepEqual(files.map((file) => [file.path, file.flag, file.fullyResolved]), [
    ["a.ts", "draft", false],
    ["b.ts", "sent", false],
    ["c.ts", "none", true],
  ]);
  // A fully resolved file stays listed until Done is ticked; an unresolved one never hides.
  assert.deepEqual(visibleReviewFiles(files, new Set()).map((file) => file.path), ["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(visibleReviewFiles(files, new Set(["c.ts", "a.ts"])).map((file) => file.path), ["a.ts", "b.ts"]);
});

test("a JSON node comment keeps its pointer and is sent as a note (row 2074)", () => {
  const anchor = { kind: "json", path: "config/app.json", pointer: "/servers/0/port", line: 7, value: "8080" } as const;
  assert.deepEqual(reviewCommentAnchorSchema.parse(anchor), anchor);
  assert.equal(reviewAnchorLabel(anchor), "config/app.json · /servers/0/port");
  const message = buildReviewFeedbackMessage([comment("j", anchor)], { workspacePath: "/repo" });
  assert.match(message, /## Note 1\nFile: config\/app\.json\nJSON pointer: \/servers\/0\/port \(line 7\)\nValue: 8080\nComment:\nComment j/);
  assert.equal(summarizeReviewDelivery(message), "Sent 1 review comment on app.json");
});

test("comments are delivered one review chat per file, naming the review task and the ids (row 2056)", () => {
  const code = (id: string, path: string, extra: Partial<ReviewComment> = {}) =>
    comment(id, { kind: "code", path, startLine: 1, endLine: 1, code: "x" }, extra);
  const list = [code("a1", "src/a.ts"), code("b1", "src/b.ts"), code("a2", "src/a.ts"), comment("p", { kind: "plan", toolCallId: "t", quote: "q" })];
  const grouped = groupCommentsForDelivery(list);
  assert.deepEqual(grouped.files.map((file) => [file.path, file.comments.map((entry) => entry.id)]), [["src/a.ts", ["a1", "a2"]], ["src/b.ts", ["b1"]]]);
  assert.deepEqual(grouped.rest.map((entry) => entry.id), ["p"]);
  const message = buildReviewFeedbackMessage(grouped.files[0]!.comments, { workspacePath: "/repo" }, { reviewTaskId: "task-9" });
  assert.match(message, /# Review conversation\nReview task: task-9\nComment ids:\n- a1: src\/a\.ts:1\n- a2: src\/a\.ts:1\n/);
  assert.match(message, /call ReviewCommentResolve/);
  assert.equal(summarizeReviewDelivery(message), "Sent 2 review comments on a.ts");
  // A file's later comments go to the chat that last received comments about it.
  const earlier = [code("a0", "src/a.ts", { sentAt: 5, deliveredTo: "chat-old" }), code("a9", "src/a.ts", { sentAt: 9, deliveredTo: "chat-new" }), code("b0", "src/b.ts", { sentAt: 7 })];
  assert.equal(existingReviewChat(earlier, "src/a.ts"), "chat-new");
  assert.equal(existingReviewChat(earlier, "src/b.ts"), null, "a comment sent to the task itself names no chat");
  assert.equal(reviewChatTitle("src/deep/a.ts"), "Review: a.ts");
});
