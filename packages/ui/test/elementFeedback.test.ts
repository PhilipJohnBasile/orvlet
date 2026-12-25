// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/elementFeedback.test.ts
// Renderer side of element feedback (specs/element-feedback.md): labels, the `/feedback` command,
// which comments a feedback task may include, its exact message and the check before creating it.
import assert from "node:assert/strict";
import test from "node:test";
import { buildCellTarget, buildTextTarget, type ElementCommentResolution, type ReviewComment } from "@orvlet/shared";
import {
  buildElementFeedbackTaskMessage,
  changedSinceReview,
  elementFeedbackCandidates,
  resolveFeedbackPath,
} from "../src/lib/elementFeedback.js";
import { buildReviewFeedbackMessage, reviewAnchorLabel, reviewAnchorQuote } from "../src/lib/reviewComments.js";
import { parseReviewSlashCommand } from "../src/review/useReviewSlashCommands.js";

const SHA = "d".repeat(64);
const TEXT = "Intro.\n\nThe quarterly revenue grew.\n\nEnd.";
const GRID = { A1: "Item", C1: "Q2", A3: "Travel", C3: "55" };

function comment(id: string, path: string, target: ReturnType<typeof buildTextTarget> | ReturnType<typeof buildCellTarget>, body: string, status: ReviewComment["status"] = "open"): ReviewComment {
  return {
    id,
    anchor: { kind: "element", path, documentKind: target.type === "text" ? "docx" : "xlsx", documentSha256: SHA, target },
    body,
    status,
    createdAt: 1,
    updatedAt: 1,
  };
}

const at = TEXT.indexOf("quarterly revenue");
const COMMENTS: ReviewComment[] = [
  comment("c1", "/w/report.docx", buildTextTarget(TEXT, at, at + 17), "Say income"),
  comment("c2", "/w/budget.xlsx", buildCellTarget({ name: "Budget", cells: GRID }, "C3"), "Check travel"),
  comment("c3", "/w/budget.xlsx", buildCellTarget({ name: "Budget", cells: GRID }, "A1"), "Rename header"),
  comment("c4", "/w/budget.xlsx", buildCellTarget({ name: "Budget", cells: GRID }, "C1"), "Gone column"),
  comment("c5", "/w/budget.xlsx", buildCellTarget({ name: "Budget", cells: GRID }, "A3"), "Resolved one", "resolved"),
];
const RESOLUTIONS: ElementCommentResolution[] = [
  { id: "c1", state: "current", detail: "The text is unchanged." },
  { id: "c2", state: "moved", detail: "The cell moved to Budget!C4.", currentSha256: "e".repeat(64), location: { ...buildCellTarget({ name: "Budget", cells: GRID }, "C3"), cell: "C4" } },
  { id: "c3", state: "stale", detail: 'The value changed from "Item" to "Line".' },
  { id: "c4", state: "deleted", detail: 'The column "Q2" is no longer in the sheet.' },
  { id: "c5", state: "current", detail: "" },
];

test("labels and quotes of element comments", () => {
  assert.equal(reviewAnchorLabel(COMMENTS[1]!.anchor), "/w/budget.xlsx · Budget!C3");
  assert.equal(reviewAnchorLabel(COMMENTS[0]!.anchor), `/w/report.docx · Text at character ${at + 1}`);
  assert.equal(reviewAnchorQuote(COMMENTS[1]!.anchor), "55");
});

test("candidates: open comments of the file; only current and moved are includable", () => {
  const candidates = elementFeedbackCandidates(COMMENTS, RESOLUTIONS, "/w/budget.xlsx");
  assert.deepEqual(
    candidates.map((entry) => [entry.comment.id, entry.includable]),
    [
      ["c2", true],
      ["c3", false],
      ["c4", false],
    ],
  );
  // A comment without a resolution yet is not includable.
  assert.equal(elementFeedbackCandidates(COMMENTS, [], "/w/budget.xlsx").some((entry) => entry.includable), false);
});

test("the feedback task message contains exactly the chosen items with the current location", () => {
  const chosen = elementFeedbackCandidates(COMMENTS, RESOLUTIONS, "/w/budget.xlsx").filter((entry) => entry.includable);
  const message = buildElementFeedbackTaskMessage(chosen);
  assert.match(message, /^Address this element feedback\. Change only the elements named below/u);
  assert.match(message, /## Item 1\nFile: \/w\/budget\.xlsx/u);
  assert.match(message, /Element: Budget!C3\nNow at: Budget!C4/u);
  assert.match(message, new RegExp(`File SHA-256 checked when this task was created: ${"e".repeat(64)}`, "u"));
  assert.match(message, /Check travel/u);
  assert.doesNotMatch(message, /Rename header|Gone column|Resolved one|Item 2/u);
});

test("the check before creating refuses comments that changed since the review", () => {
  assert.deepEqual(changedSinceReview(["c1", "c2"], RESOLUTIONS), []);
  assert.deepEqual(
    changedSinceReview(["c1", "c2"], [RESOLUTIONS[0]!, { ...RESOLUTIONS[1]!, state: "stale" }]),
    ["c2"],
  );
  assert.deepEqual(changedSinceReview(["c9"], RESOLUTIONS), ["c9"]);
});

test("the review comments send includes element comments in the same form", () => {
  const text = buildReviewFeedbackMessage([COMMENTS[1]!], { workspacePath: "/w" });
  assert.match(text, /# Element comments \(change only these elements\):/u);
  assert.match(text, /Element: Budget!C3/u);
  assert.match(text, /Row label: "Travel"/u);
});

test("/feedback parsing and path resolution stay inside the workspace", () => {
  assert.deepEqual(parseReviewSlashCommand("/feedback docs/report.docx"), { name: "feedback", path: "docs/report.docx" });
  assert.deepEqual(parseReviewSlashCommand("/feedback"), { name: "feedback", path: "" });
  assert.equal(resolveFeedbackPath("/w/project", "docs/report.docx"), "/w/project/docs/report.docx");
  assert.equal(resolveFeedbackPath("/w/project/", "/w/project/a.xlsx"), "/w/project/a.xlsx");
  assert.equal(resolveFeedbackPath("/w/project", "../other/a.xlsx"), null);
  assert.equal(resolveFeedbackPath("/w/project", "/etc/hosts"), null);
  assert.equal(resolveFeedbackPath("/w/project", '"my deck.pptx"'), "/w/project/my deck.pptx");
});

test("a feedback task with two pinned requests is one message with an edit target per item (batch)", () => {
  const chosen = elementFeedbackCandidates(COMMENTS, RESOLUTIONS, "/w/budget.xlsx").filter((entry) => entry.includable);
  const textChosen = elementFeedbackCandidates(COMMENTS, RESOLUTIONS, "/w/report.docx");
  const message = buildElementFeedbackTaskMessage([...chosen, ...textChosen]);
  assert.match(message, /Apply the changes with the EditDocumentElements tool/u);
  assert.match(
    message,
    /## Item 1[\s\S]*Edit target \(EditDocumentElements\): \{"type":"cell","sheet":"Budget","cell":"C4","value":"55","row_key":"Travel","column_key":"Q2","row_fingerprint":"[0-9a-f]{16}","column_fingerprint":"[0-9a-f]{16}"\}/u,
  );
  assert.match(message, /## Item 2[\s\S]*Edit target \(EditDocumentElements\): \{"type":"text","quote":"quarterly revenue","start":12/u);
  assert.equal((message.match(/## Item /gu) ?? []).length, 2);
});

test("labels of HTML/SVG element and time-range comments", () => {
  const markup: ReviewComment = {
    id: "m1",
    anchor: { kind: "element", path: "/w/page.html", documentKind: "markup", documentSha256: SHA, target: { type: "markupElement", elementId: "headline", tag: "h1", text: "Results" } },
    body: "Shorter",
    status: "open",
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(reviewAnchorLabel(markup.anchor), "/w/page.html · #headline <h1>");
  assert.equal(reviewAnchorQuote(markup.anchor), "Results");
  const time: ReviewComment = {
    ...markup,
    id: "t1",
    anchor: { kind: "element", path: "/w/clip.wav", documentKind: "media", documentSha256: SHA, target: { type: "timeRange", mediaSha256: SHA, durationMs: 9_000, startMs: 1_000, endMs: 2_500 } },
  };
  assert.equal(reviewAnchorLabel(time.anchor), "/w/clip.wav · Time 0:01.0–0:02.5");
});
