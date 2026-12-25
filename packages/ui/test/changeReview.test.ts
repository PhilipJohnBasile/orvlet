// Run with: pnpm exec tsx --test packages/ui/test/changeReview.test.ts
// Review changes (specs/change-review.md): collection limits, anchoring to diff lines, staleness by
// fingerprint, the Fix steer, the command-palette request and the status text.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CHANGE_REVIEW_MAX_FILE_PATCH_CHARS,
  CHANGE_REVIEW_MAX_FILES,
  type ChangeReviewFinding,
} from "@orvlet/shared/change-review";
import {
  anchorChangeReviewFindings,
  buildChangeReviewFixComment,
  collectChangeReviewFiles,
  describeChangeReviewPhase,
  formatChangeReviewSummary,
  formatChangeReviewUsage,
  getChangeReviewKey,
  getPatchNewSideLines,
  type ChangeReviewCandidate,
} from "@/lib/changeReview.js";
import { useChangeReviewStore } from "@/lib/changeReviewStore.js";
import { registerChangeReviewTarget, requestChangeReview } from "@/lib/changeReviewCommand.js";
import { buildDiffCommentMessage } from "@/lib/diffCommentSteer.js";
import { getReviewDiffFingerprint } from "@/GitPane/reviewState.js";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,4 +10,5 @@ function sum(values) {",
  "   let total = 0;",
  "-  for (let i = 0; i < values.length; i++) {",
  "+  for (let i = 0; i <= values.length; i++) {",
  "+    // count",
  "     total += values[i];",
  "   }",
  "",
].join("\n");

function candidate(path: string, patch: string | null, extra: Partial<ChangeReviewCandidate> = {}): ChangeReviewCandidate {
  return {
    changePath: `/w/${path}`,
    displayPath: path,
    kind: "modified",
    diff: { availability: "patch", patch, beforeContent: "x", afterContent: "y" },
    ...extra,
  };
}

function finding(extra: Partial<ChangeReviewFinding>): ChangeReviewFinding {
  return { path: "src/a.ts", startLine: 11, endLine: 11, severity: "high", title: "Off by one", body: "Use <.", ...extra };
}

test("new-side lines include added and context lines, not removed ones", () => {
  assert.deepEqual([...getPatchNewSideLines(PATCH)].sort((a, b) => a - b), [10, 11, 12, 13, 14]);
});

test("collects patches within the limits and says what was skipped", () => {
  const big = `@@ -1 +1 @@\n+${"x".repeat(CHANGE_REVIEW_MAX_FILE_PATCH_CHARS + 1000)}`;
  const collection = collectChangeReviewFiles([
    candidate("src/a.ts", PATCH),
    candidate("gone.ts", null, { kind: "deleted" }),
    candidate("img.png", null, { diff: { availability: "binary", patch: null, beforeContent: null, afterContent: null } }),
    candidate("new.ts", null, { diff: { availability: "patch", patch: null, beforeContent: null, afterContent: "a\nb\n" } }),
    candidate("big.ts", big),
  ]);
  assert.deepEqual(
    collection.files.map((file) => file.path),
    ["src/a.ts", "new.ts", "big.ts"],
  );
  assert.equal(collection.files[1]?.patch, "--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n+a\n+b");
  assert.ok(collection.files[2]!.patch.length < big.length);
  assert.match(collection.files[2]!.patch, /was cut\]$/u);
  assert.deepEqual(collection.skipped, [
    { path: "gone.ts", reason: "deleted" },
    { path: "img.png", reason: "binary" },
  ]);
  const many = collectChangeReviewFiles(
    Array.from({ length: CHANGE_REVIEW_MAX_FILES + 2 }, (_, index) => candidate(`f${index}.ts`, PATCH)),
  );
  assert.equal(many.files.length, CHANGE_REVIEW_MAX_FILES);
  assert.equal(many.skipped.length, 2);
  assert.equal(many.skipped[0]?.reason, "file limit");
});

test("anchors findings to changed lines; others are file-level; unknown paths are dropped", () => {
  const reviewed = [{ changePath: "/w/src/a.ts", displayPath: "src/a.ts", patch: PATCH, fingerprint: "f" }];
  const result = anchorChangeReviewFindings(
    [
      finding({}),
      finding({ startLine: 14, endLine: 12, title: "Range" }),
      finding({ startLine: 40, endLine: 41, title: "Far away" }),
      finding({ path: "./src/a.ts", startLine: 12, endLine: 12, title: "Dot path" }),
      finding({ path: "b/src/a.ts", startLine: 11, endLine: 11, title: "Git prefix" }),
      finding({ path: "other.ts", title: "Unknown" }),
    ],
    reviewed,
  );
  assert.equal(result.droppedCount, 1);
  assert.deepEqual(
    result.findings.map((item) => [item.title, item.startLine, item.endLine, item.anchored, item.changePath]),
    [
      ["Off by one", 11, 11, true, "/w/src/a.ts"],
      ["Range", 12, 14, true, "/w/src/a.ts"],
      ["Far away", 40, 41, false, "/w/src/a.ts"],
      ["Dot path", 12, 12, true, "/w/src/a.ts"],
      ["Git prefix", 11, 11, true, "/w/src/a.ts"],
    ],
  );
  assert.equal(new Set(result.findings.map((item) => item.id)).size, 5);
});

test("a changed diff fingerprint marks the review stale", () => {
  const before = getReviewDiffFingerprint({ added: 2, removed: 1, diff: { availability: "patch", patch: PATCH, afterContent: null } });
  const same = getReviewDiffFingerprint({ added: 2, removed: 1, diff: { availability: "patch", patch: PATCH, afterContent: null } });
  const changed = getReviewDiffFingerprint({
    added: 2,
    removed: 1,
    diff: { availability: "patch", patch: PATCH.replace("// count", "// counted"), afterContent: null },
  });
  assert.equal(before, same);
  assert.notEqual(before, changed);
});

test("Fix sends the finding as an anchored diff comment with the quoted new code", () => {
  const comment = buildChangeReviewFixComment(finding({ startLine: 11, endLine: 12, body: "Use < instead of <=." }), PATCH);
  assert.deepEqual(comment.range, { start: 11, end: 12, side: "additions" });
  assert.equal(comment.code, "  for (let i = 0; i <= values.length; i++) {\n    // count");
  assert.equal(comment.comment, "Fix this review finding (high): Off by one\n\nUse < instead of <=.");
  const message = buildDiffCommentMessage({ workspacePath: "/w", path: "src/a.ts", comment });
  assert.match(message, /src\/a\.ts/u);
  assert.match(message, /Fix this review finding \(high\): Off by one/u);
});

test("status text", () => {
  assert.equal(formatChangeReviewSummary(0), "Review complete — 0 issues found");
  assert.equal(formatChangeReviewSummary(1), "Review complete — 1 issue found");
  assert.equal(describeChangeReviewPhase("reading", "Read src/a.ts"), "reading src/a.ts");
  assert.equal(describeChangeReviewPhase("reviewing"), "waiting for the model");
  assert.equal(describeChangeReviewPhase("collecting"), "collecting changes");
  assert.equal(formatChangeReviewUsage({ totalTokens: 12345 }, undefined), "12,345 tokens");
  assert.equal(formatChangeReviewUsage({ totalTokens: 12345 }, 0.0234), "12,345 tokens · $0.02");
  assert.equal(formatChangeReviewUsage({ totalTokens: 10 }, 0.0001), "10 tokens · <$0.01");
  assert.equal(formatChangeReviewUsage({ totalTokens: 0 }, undefined), null);
  assert.equal(
    getChangeReviewKey({ workspacePath: "/w", workspaceIdentity: " ssh://host/w ", sourceId: "staged" }),
    "ssh://host/w\u0000staged",
  );
});

test("the store applies results only for the current running operation", () => {
  const store = useChangeReviewStore.getState();
  store.begin("k", "op1", "unstaged changes", 1);
  assert.equal(store.updateRunning("k", "op1", { phase: "reviewing" }), true);
  assert.equal(useChangeReviewStore.getState().stop("k", "op1", 2), true);
  // A late result of the stopped review is dropped.
  assert.equal(useChangeReviewStore.getState().updateRunning("k", "op1", { status: "done" }), false);
  assert.equal(useChangeReviewStore.getState().entries.k?.status, "stopped");
  useChangeReviewStore.getState().begin("k", "op2", "unstaged changes", 3);
  assert.equal(useChangeReviewStore.getState().updateRunning("k", "op1", { status: "done" }), false);
  assert.equal(useChangeReviewStore.getState().updateRunning("k", "op2", { status: "done" }), true);
  useChangeReviewStore.getState().dismiss("k", "finding-0");
  useChangeReviewStore.getState().dismiss("k", "finding-0");
  assert.deepEqual(useChangeReviewStore.getState().entries.k?.dismissedIds, ["finding-0"]);
  useChangeReviewStore.getState().clear("k");
  assert.equal(useChangeReviewStore.getState().entries.k, undefined);
});

test("a palette request starts the matching pane's review once, and expires", () => {
  const started: string[] = [];
  let enabled = false;
  const dispose = registerChangeReviewTarget({
    workspaceKey: "/w",
    start: () => started.push("/w"),
    enabled: () => enabled,
  });
  const other = registerChangeReviewTarget({ workspaceKey: "/other", start: () => started.push("/other"), enabled: () => true });
  requestChangeReview("/w");
  assert.deepEqual(started, []);
  enabled = true;
  // Re-registration (a pane that mounts or becomes able to review) delivers the waiting request.
  const again = registerChangeReviewTarget({ workspaceKey: "/w", start: () => started.push("/w2"), enabled: () => true });
  assert.equal(started.length, 1);
  again();
  requestChangeReview("/w", Date.now() - 20_000);
  const late = registerChangeReviewTarget({ workspaceKey: "/w", start: () => started.push("late"), enabled: () => true });
  assert.ok(!started.includes("late"));
  late();
  dispose();
  other();
});
