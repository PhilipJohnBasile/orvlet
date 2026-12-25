import "./domGlobals.js";
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/unifiedDiffReviewLoop.test.tsx
// Unified inline diff-comment & PR-review loop (specs/diff-review.md):
// 1. Combining saved user review comments + AI findings into DiffViewer annotations without breaking memoization.
// 2. Inline hover `+` gutter trigger via DiffLineContextMenu / DiffViewerLineTracking.
// 3. Single-thread vs. queue-all behavior & clickable file:line jump anchors in ReviewCommentsPane / ReviewFilesList.
// 4. One-click import of saved workspace review comments into SubmitPullRequestReviewDialog with head-SHA staleness safety.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitHubPullRequestReviewDiff, ReviewComment } from "@orvlet/shared";
import { V4_WIRE_PROTOCOL_VERSION } from "@orvlet/shared/orvlet-protocol-v4";
import { DiffLineContextMenu, type DiffLineComment } from "../src/DiffLineContextMenu.js";
import type { DiffViewerLineTracking } from "../src/components/ui/diff-viewer.js";
import { ChangeReviewFindingCard } from "../src/GitPane/ChangeReviewFindingCard.js";
import { DiffSavedCommentCard, useCombinedDiffAnnotations } from "../src/GitPane/DiffSavedCommentCard.js";
import type { ChangeReviewFindingView } from "../src/GitPane/useChangeReview.js";
import { SubmitPullRequestReviewDialog } from "../src/git-action-menu/SubmitPullRequestReviewDialog.js";
import {
  describeSavedReviewCommentSkipReason,
  planSavedReviewCommentImport,
} from "../src/git-action-menu/importSavedReviewComments.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  buildDiffLineAnnotations,
  diffAnnotationKey,
  groupReviewCommentsByNormalizedPath,
  partitionDiffReviewComments,
} from "../src/lib/diffAnnotations.js";
import {
  getReviewAnchorJumpTarget,
  selectCommentsToSend,
  type ReviewAnchorJumpTarget,
} from "../src/lib/reviewComments.js";
import { registerReviewDiffJumpTarget, requestReviewDiffJump } from "../src/lib/reviewDiffJump.js";
import { ReviewCommentsPane } from "../src/review/ReviewCommentsPane.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { testDom } from "./domGlobals.js";

const globals = globalThis as unknown as Record<string, unknown>;
globals.DOMRect ??=
  testDom.window.DOMRect ??
  class {
    constructor(
      public x = 0,
      public y = 0,
      public width = 0,
      public height = 0,
    ) {}
  };
globals.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const PATCH = [
  "diff --git a/src/example.ts b/src/example.ts",
  "--- a/src/example.ts",
  "+++ b/src/example.ts",
  "@@ -10,4 +10,5 @@ function compute(items) {",
  "   let total = 0;",
  "-  for (let i = 0; i < items.length; i++) {",
  "+  for (let i = 0; i <= items.length; i++) {",
  "+    // count",
  "     total += items[i];",
  "   }",
].join("\n");

function makeComment(
  id: string,
  anchor: ReviewComment["anchor"],
  extra: Partial<ReviewComment> = {},
): ReviewComment {
  return {
    id,
    anchor,
    body: `Comment body ${id}`,
    status: "open",
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function makeFinding(extra: Partial<ChangeReviewFindingView> = {}): ChangeReviewFindingView {
  return {
    id: "finding-0",
    path: "src/example.ts",
    changePath: "/w/src/example.ts",
    startLine: 11,
    endLine: 11,
    severity: "high",
    priority: "P1",
    title: "Off-by-one loop bound",
    body: "Use < instead of <=.",
    anchored: true,
    stale: false,
    sent: false,
    ...extra,
  };
}

function typeTextarea(doc: Document, selector: string, value: string) {
  const field = doc.querySelector<HTMLTextAreaElement>(selector);
  assert.ok(field, `expected ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")?.set;
  assert.ok(setter);
  setter.call(field, value);
  field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

async function settle(predicate: () => boolean, label: string) {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  assert.fail(label);
}

const tick = () => act(async () => new Promise((resolve) => setTimeout(resolve, 15)));

test("combines saved user review comments and AI findings into sorted unique DiffViewer annotations", () => {
  const diff = {
    availability: "patch" as const,
    patch: PATCH,
    beforeContent: "before",
    afterContent: "after",
  };
  const comments: ReviewComment[] = [
    makeComment("c-add", { kind: "diff", path: "./src/example.ts", startLine: 11, endLine: 11, side: "additions", code: "+  for" }),
    makeComment("c-del", { kind: "diff", path: "a/src/example.ts", startLine: 11, endLine: 11, side: "deletions", code: "-  for" }),
    makeComment("c-out", { kind: "diff", path: "src/example.ts", startLine: 99, endLine: 99, side: "additions", code: "tail()" }),
    makeComment("c-plan", { kind: "plan", toolCallId: "t1", quote: "step 1" }),
  ];

  const grouped = groupReviewCommentsByNormalizedPath(comments);
  assert.deepEqual(
    grouped.get("src/example.ts")?.map((entry) => entry.id),
    ["c-add", "c-del", "c-out"],
    "normalizes paths and skips plan anchors",
  );

  const partitioned = partitionDiffReviewComments(grouped.get("src/example.ts"), diff, true);
  assert.deepEqual(
    partitioned.inlineComments.map((entry) => entry.id),
    ["c-add", "c-del"],
  );
  assert.deepEqual(
    partitioned.fileLevelComments.map((entry) => entry.id),
    ["c-out"],
    "comments outside visible hunks stay visible at file level",
  );

  // Plain-text fallback routes every comment to file-level without dropping any.
  const plainFallback = partitionDiffReviewComments(grouped.get("src/example.ts"), diff, false);
  assert.equal(plainFallback.inlineComments.length, 0);
  assert.equal(plainFallback.fileLevelComments.length, 3);

  const findings = [makeFinding({ id: "f1", endLine: 11 }), makeFinding({ id: "f2", endLine: 12 })];
  const combined = buildDiffLineAnnotations(findings, partitioned.inlineComments);
  assert.deepEqual(combined.lineAnnotations, [
    { side: "deletions", lineNumber: 11, metadata: undefined },
    { side: "additions", lineNumber: 11, metadata: undefined },
    { side: "additions", lineNumber: 12, metadata: undefined },
  ]);
  const sharedBucket = combined.buckets.get(diffAnnotationKey("additions", 11));
  assert.deepEqual(sharedBucket?.comments.map((entry) => entry.id), ["c-add"]);
  assert.deepEqual(sharedBucket?.findings.map((entry) => entry.id), ["f1"]);
  assert.deepEqual(
    combined.buckets.get(diffAnnotationKey("deletions", 11))?.comments.map((entry) => entry.id),
    ["c-del"],
  );

  // Empty inputs return undefined lineAnnotations so DiffViewer preserves memoization.
  const empty = buildDiffLineAnnotations([], []);
  assert.equal(empty.lineAnnotations, undefined);
});

test("useCombinedDiffAnnotations keeps stable annotation references across unrelated renders and renders both kinds on shared lines", async () => {
  const diff = {
    path: "/w/src/example.ts",
    availability: "patch" as const,
    patch: PATCH,
    beforeContent: "before",
    afterContent: "after",
    summary: null,
  };
  const saved = [
    makeComment("c-shared", { kind: "diff", path: "src/example.ts", startLine: 11, endLine: 11, side: "additions", code: "+  for" }),
  ];
  const findings = [makeFinding({ id: "f-shared", endLine: 11 })];
  const findingActions = { canFix: true, onFix: async () => true, onDismiss: () => undefined };
  const commentActions = { onToggleStatus: async () => true, onRemove: async () => true };

  const observed: Array<ReturnType<typeof useCombinedDiffAnnotations>> = [];
  function Harness({ tick: _tick }: { tick: number }) {
    const result = useCombinedDiffAnnotations({
      inlineFindings: findings,
      findingActions,
      savedComments: saved,
      savedCommentActions: commentActions,
      diffState: diff,
      rendersInline: true,
    });
    observed.push(result);
    return (
      <div data-testid="combined-slot">
        {result.annotationProps.lineAnnotations?.map((annotation, idx) => (
          <div key={idx}>{result.annotationProps.renderAnnotation?.(annotation)}</div>
        ))}
      </div>
    );
  }

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<Harness tick={1} />));
  await act(async () => root.render(<Harness tick={2} />));

  try {
    assert.equal(observed.length, 2);
    assert.strictEqual(
      observed[0]!.annotationProps.lineAnnotations,
      observed[1]!.annotationProps.lineAnnotations,
      "lineAnnotations array identity is preserved across unrelated parent re-renders",
    );
    assert.strictEqual(
      observed[0]!.annotationProps.renderAnnotation,
      observed[1]!.annotationProps.renderAnnotation,
      "renderAnnotation identity is preserved across unrelated parent re-renders",
    );
    assert.equal(container.querySelectorAll('[data-testid="diff-saved-comment"]').length, 1);
    assert.equal(container.querySelectorAll('[data-testid="change-review-finding"]').length, 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("inline cards distinguish user review comments from AI findings", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const queued: string[] = [];
  const comment = makeComment("c-inline", {
    kind: "diff",
    path: "src/example.ts",
    startLine: 11,
    endLine: 11,
    side: "additions",
    code: "+  for",
  });
  const finding = makeFinding();

  await act(async () =>
    root.render(
      <div>
        <DiffSavedCommentCard
          comment={comment}
          actions={{
            onToggleStatus: async () => true,
            onRemove: async () => true,
            onQueueToNextTurn: async (id) => {
              queued.push(id);
              return 1;
            },
          }}
        />
        <ChangeReviewFindingCard
          finding={finding}
          actions={{
            canFix: true,
            onFix: async () => true,
            onDismiss: () => undefined,
          }}
        />
      </div>,
    ),
  );

  try {
    assert.equal(container.querySelector('[data-testid="diff-saved-comment-kind"]')?.textContent, "Your comment");
    assert.match(container.querySelector('[data-testid="change-review-finding-kind"]')?.textContent ?? "", /AI finding/u);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="diff-saved-comment-queue"]')!.click());
    assert.deepEqual(queued, ["c-inline"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("gutter `+` comment trigger opens the comment dialog, respects active selection, and guards cross-side ranges", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const saved: DiffLineComment[] = [];
  let tracking: DiffViewerLineTracking | undefined;

  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <DiffLineContextMenu
          path="src/example.ts"
          textSource={{ kind: "patch", patch: PATCH }}
          onComment={async () => true}
          onSaveComment={async (entry) => {
            saved.push(entry);
            return true;
          }}
        >
          {(lineTracking) => {
            tracking = lineTracking;
            return <div data-testid="diff-child">diff</div>;
          }}
        </DiffLineContextMenu>
      </OrvletIntlProvider>,
    ),
  );

  try {
    assert.ok(tracking?.onGutterComment, "onGutterComment is exposed when commenting is enabled");
    // Cross-side selection shows notice instead of opening the dialog.
    await act(async () => {
      tracking!.onSelectLines({ start: 11, end: 12, side: "deletions", endSide: "additions" });
      tracking!.onGutterComment!({ start: 12, end: 12, side: "additions" });
    });
    const doc = container.ownerDocument;
    assert.ok(doc.querySelector('[data-testid="diff-cross-side-notice"]'));
    assert.equal(doc.querySelector('[data-testid="diff-comment-dialog"]'), null);

    // Same-side range selection containing the clicked line is preserved by `+`.
    await act(async () => {
      tracking!.onSelectLines({ start: 11, end: 12, side: "additions" });
      tracking!.onHoverLine({ lineNumber: 12, side: "additions", text: "+    // count" });
      tracking!.onGutterComment!({ start: 12, end: 12, side: "additions" });
    });
    assert.ok(doc.querySelector('[data-testid="diff-comment-dialog"]'), "comment dialog opened from `+` trigger");
    assert.match(doc.querySelector('[data-testid="diff-comment-dialog"]')?.textContent ?? "", /src\/example\.ts:11-12/u);
    await act(async () => {
      typeTextarea(doc, '[data-testid="diff-comment-input"]', "Loop should stop before length.");
    });
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="diff-comment-save"]')!.click());
    await tick();
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0]?.range, { side: "additions", start: 11, end: 12 });
    assert.equal(saved[0]?.comment, "Loop should stop before length.");
  } finally {
    await act(async () => root.unmount());
  }
});

test("ReviewCommentsPane queues only a single thread per card, keeps Queue all unsent, and fires clickable anchor jumps", async () => {
  const c1 = makeComment("c1", { kind: "diff", path: "src/a.ts", startLine: 10, endLine: 10, side: "additions", code: "const a = 1;" });
  const c2 = makeComment("c2", { kind: "code", path: "src/b.ts", startLine: 24, endLine: 26, code: "return b;" });
  assert.deepEqual(selectCommentsToSend([c1, c2], "unsent", ["c2"]).map((item) => item.id), ["c2"]);
  assert.deepEqual(selectCommentsToSend([c1, c2], "unsent").map((item) => item.id), ["c1", "c2"]);
  assert.deepEqual(getReviewAnchorJumpTarget(c1, { state: "moved", startLine: 14, endLine: 14 }), {
    path: "src/a.ts",
    line: 14,
    side: "additions",
    anchorKind: "diff",
    commentId: "c1",
  });

  // Diff jump bus delivers once to the matching workspace and expires old requests.
  const receivedJumps: string[] = [];
  const disposeJump = registerReviewDiffJumpTarget({
    workspaceKey: "/w",
    jump: (req) => receivedJumps.push(`${req.path}:${req.commentId ?? ""}`),
  });
  requestReviewDiffJump({ workspaceKey: "/w", path: "src/a.ts", line: 10, commentId: "c1" });
  requestReviewDiffJump({ workspaceKey: "/other", path: "src/z.ts" }, Date.now() - 20_000);
  disposeJump();
  assert.deepEqual(receivedJumps, ["src/a.ts:c1"]);

  const stored: ReviewComment[] = [{ ...c1 }, { ...c2 }];
  const markedBatches: string[][] = [];
  let chatCounter = 0;
  const reviewCommentService = {
    list: async () => stored.map((item) => ({ ...item })),
    markSent: async ({ ids, deliveredTo }: { ids: string[]; deliveredTo?: string }) => {
      markedBatches.push([...ids]);
      for (const item of stored) {
        if (ids.includes(item.id)) Object.assign(item, { sentAt: 100, ...(deliveredTo ? { deliveredTo } : {}) });
      }
    },
    update: async () => undefined,
    remove: async () => undefined,
  };
  const fileService = {
    readTextFile: async () => ({ content: "", isBinary: false, truncated: false }),
  };
  const agent = {
    async helloConversationV4() {
      return {
        kind: "hello",
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: "t",
        clientMode: "desktop-continuous",
        deliveryProfile: "continuous",
        serverTime: Date.now(),
        capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" },
        auth: {},
      };
    },
    async initializeConversationV4() {},
    async subscribeConversationV4() {
      return { ack: { subscriptionId: "s-1", mode: "snapshot", logEpoch: "epoch" } };
    },
    async unsubscribeConversationV4() {},
    async sendConversationCommandV4({ envelope }: { envelope: { commandId: string } }) {
      chatCounter += 1;
      return {
        commandId: envelope.commandId,
        status: "accepted",
        revisionAtDecision: 1,
        result: { type: "createSession", sessionId: `chat-${chatCounter}` },
      };
    },
    onDynamicConversationFrame: () => () => ({ dispose() {} }),
    onDynamicSessionsIndexFrame: () => () => ({ dispose() {} }),
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
  };

  const jumps: ReviewAnchorJumpTarget[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={{ reviewCommentService, orvletAgentService: agent, fileService } as unknown as IServiceAccessor}>
        <TabStoreProvider>
          <ReviewCommentsPane
            tab={{
              id: "tab-1",
              type: "artifact",
              workspaceKey: "/w",
              workspacePath: "/w",
              taskId: "task-1",
              target: { kind: "review-comments", title: "Review comments" },
            }}
            onJumpToLocation={(target) => jumps.push(target)}
          />
        </TabStoreProvider>
      </ServiceProvider>,
    ),
  );

  try {
    await settle(
      () => container.querySelectorAll('[data-testid="review-comment"]').length === 2,
      "both saved comments render",
    );
    assert.match(
      container.querySelector('[data-testid="review-comments-send"]')?.textContent ?? "",
      /Queue all unsent \(2\)/u,
      "explicit Queue all unsent header action shown when multiple unsent threads exist",
    );

    // Compact list clickable anchor jumps to file & line.
    const anchorLinks = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="review-comment-anchor-link"]')];
    assert.equal(anchorLinks.length, 2);
    await act(async () => anchorLinks[0]!.click());
    assert.deepEqual(jumps.at(-1), {
      path: "src/a.ts",
      line: 10,
      side: "additions",
      anchorKind: "diff",
      commentId: "c1",
    });

    // ReviewFilesList clickable file link also invokes onJumpToLocation.
    const fileLinks = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="review-file-link"]')];
    assert.equal(fileLinks.length, 2);
    await act(async () => fileLinks[1]!.click());
    assert.equal(jumps.at(-1)?.path, "src/b.ts");
    assert.equal(jumps.at(-1)?.line, 24);

    // Switch to Thread cards: clicking "Queue for turn" on card #2 queues ONLY c2, NOT c1!
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="review-comments-thread-toggle"]')!.click());
    const threadAnchorLinks = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="review-thread-anchor-link"]')];
    assert.equal(threadAnchorLinks.length, 2);
    await act(async () => threadAnchorLinks[1]!.click());
    assert.equal(jumps.at(-1)?.path, "src/b.ts");

    const queueButtons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="review-thread-queue"]')];
    assert.equal(queueButtons.length, 2);
    await act(async () => queueButtons[1]!.click());
    await settle(() => markedBatches.length === 1, "single thread sent");
    assert.deepEqual(markedBatches, [["c2"]], "single-thread Queue for turn sends only that thread");

    // Remaining unsent comment c1 is still unsent; clicking the top-level send button sends c1.
    await settle(
      () => /Send 1 open comment/u.test(container.querySelector('[data-testid="review-comments-send"]')?.textContent ?? ""),
      "top-level button reflects 1 remaining unsent comment",
    );
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="review-comments-send"]')!.click());
    await settle(() => markedBatches.length === 2, "remaining comment sent");
    assert.deepEqual(markedBatches, [["c2"], ["c1"]]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("PR review saved-comment import filters unmatched files/lines and enforces head-SHA staleness safety", async () => {
  const HEAD = "a".repeat(40);
  const MOVED_HEAD = "b".repeat(40);
  const diff: GitHubPullRequestReviewDiff = {
    headSha: HEAD,
    files: [
      {
        path: "src/example.ts",
        status: "modified",
        patch: "@@ -4,2 +4,2 @@\n-oldCall()\n+newCall()\n keep()",
      },
      {
        path: "assets/logo.png",
        status: "modified",
        patch: null,
      },
    ],
  };
  const savedComments: ReviewComment[] = [
    makeComment("valid-right", { kind: "diff", path: "./src/example.ts", startLine: 4, endLine: 4, side: "additions", code: "+newCall()" }, { body: "Check newCall error handling." }),
    makeComment("valid-left", { kind: "diff", path: "src/example.ts", startLine: 4, endLine: 4, side: "deletions", code: "-oldCall()" }, { body: "Confirm oldCall removal is safe." }),
    makeComment("missing-file", { kind: "diff", path: "src/outside-pr.ts", startLine: 9, endLine: 9, side: "additions", code: "x" }, { body: "Not in PR." }),
    makeComment("outside-hunk", { kind: "code", path: "src/example.ts", startLine: 99, endLine: 99, code: "far()" }, { body: "Far line." }),
    makeComment("no-patch", { kind: "code", path: "assets/logo.png", startLine: 1, endLine: 1, code: "" }, { body: "Binary file." }),
    makeComment("resolved-skip", { kind: "diff", path: "src/example.ts", startLine: 5, endLine: 5, side: "additions", code: " keep()" }, { status: "resolved", body: "Already done." }),
  ];

  // Pure planner checks:
  const plan = planSavedReviewCommentImport({
    savedComments,
    diff,
    confirmedHeadSha: HEAD,
    liveHeadSha: HEAD,
    existingDrafts: [],
  });
  assert.equal(plan.staleHead, false);
  assert.equal(plan.candidateCount, 5);
  assert.deepEqual(
    plan.importable.map((item) => item.draft),
    [
      { path: "src/example.ts", line: 4, side: "RIGHT", body: "Check newCall error handling." },
      { path: "src/example.ts", line: 4, side: "LEFT", body: "Confirm oldCall removal is safe." },
    ],
  );
  assert.deepEqual(
    plan.skipped.map((item) => [item.path, item.reason, describeSavedReviewCommentSkipReason(item.reason)]),
    [
      ["src/outside-pr.ts", "file-not-in-pr", "File is not in this pull request diff"],
      ["src/example.ts", "line-not-in-diff", "Line is outside the pull request diff hunks"],
      ["assets/logo.png", "no-patch", "File has no commentable patch in this pull request"],
    ],
  );

  // Head-SHA staleness checks (both liveHeadSha drift and diff.headSha mismatch):
  const staleLive = planSavedReviewCommentImport({
    savedComments,
    diff,
    confirmedHeadSha: HEAD,
    liveHeadSha: MOVED_HEAD,
    existingDrafts: [],
  });
  assert.equal(staleLive.staleHead, true);
  assert.equal(staleLive.importable.length, 0);

  const staleDiff = planSavedReviewCommentImport({
    savedComments,
    diff: { ...diff, headSha: MOVED_HEAD },
    confirmedHeadSha: HEAD,
    existingDrafts: [],
  });
  assert.equal(staleDiff.staleHead, true);
  assert.equal(staleDiff.importable.length, 0);

  // Rendered SubmitPullRequestReviewDialog end-to-end check:
  const submissions: unknown[] = [];
  const services = {
    gitService: {
      async getPullRequestReviewDiff() {
        return { ok: true as const, value: diff };
      },
      async submitPullRequestReview(request: unknown) {
        submissions.push(request);
        return { ok: true as const, value: { id: 1, state: "COMMENTED", url: null } };
      },
    },
  };
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const renderDialog = async (liveHead = HEAD) =>
    act(async () =>
      root.render(
        <ServiceProvider services={services as never}>
          <OrvletIntlProvider>
            <SubmitPullRequestReviewDialog
              open
              onOpenChange={() => undefined}
              workspacePath="/w"
              number={42}
              headSha={liveHead}
              savedReviewComments={savedComments}
              onSubmitted={() => undefined}
            />
          </OrvletIntlProvider>
        </ServiceProvider>,
      ),
    );

  await renderDialog(HEAD);
  try {
    const doc = container.ownerDocument;
    await settle(
      () => doc.querySelector('[data-testid="git-pr-review-import-saved"]')?.textContent === "Import saved comments (2)",
      "import button shows 2 valid saved comments",
    );
    const skippedText = doc.querySelector('[data-testid="git-pr-review-import-skipped"]')?.textContent ?? "";
    assert.match(skippedText, /src\/outside-pr\.ts:9 — File is not in this pull request diff/u);
    assert.match(skippedText, /src\/example\.ts:99 — Line is outside the pull request diff hunks/u);

    // Simulate PR head moving in the background: import is disabled and staleness warning appears!
    await renderDialog(MOVED_HEAD);
    assert.ok(doc.querySelector('[data-testid="git-pr-review-import-stale"]'));
    assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-import-saved"]')?.disabled, true);

    // Restore matching head and click Import saved comments (2).
    await renderDialog(HEAD);
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-import-saved"]')!.click());
    assert.equal(submissions.length, 0, "importing comments stays draft-only");
    assert.match(doc.querySelector('[data-testid="git-pr-review-drafts"]')?.textContent ?? "", /Check newCall error handling\./u);
    assert.match(doc.querySelector('[data-testid="git-pr-review-drafts"]')?.textContent ?? "", /Confirm oldCall removal is safe\./u);
    assert.ok(doc.querySelector('[data-testid="git-pr-review-import-staged"]'), "shows all eligible comments are staged");
    assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-import-saved"]')?.disabled, true);

    // Confirm and submit sends both imported drafts with frozen confirmedHead.
    await act(async () => {
      typeTextarea(doc, "#git-pr-review-body", "Sharing inline feedback.");
    });
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-continue"]')!.click());
    await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-submit"]')!.click());
    await tick();
    assert.equal(submissions.length, 1);
    assert.deepEqual(submissions[0], {
      workspacePath: "/w",
      number: 42,
      event: "COMMENT",
      body: "Sharing inline feedback.",
      headSha: HEAD,
      comments: [
        { path: "src/example.ts", line: 4, side: "RIGHT", body: "Check newCall error handling." },
        { path: "src/example.ts", line: 4, side: "LEFT", body: "Confirm oldCall removal is safe." },
      ],
    });
  } finally {
    await act(async () => root.unmount());
  }
});
