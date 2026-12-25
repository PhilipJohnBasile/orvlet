// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// UI unit tests for Wave 3C (specs/forge-files-worktree-dx.md):
// resizable CsvGrid & SpreadsheetSheetView, resolved-thread avatar folding,
// PR review comment Add-to-chat formatting, label description tooltips,
// FilePreviewCopyButton, and native Finder FilePillDragHandle / useNativeFileDrag.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ElementSnapshot, ReviewComment } from "@orvlet/shared";
import { CsvGrid } from "../src/review/CsvGrid.js";
import { FilePillDragHandle } from "../src/review/FilePillDragHandle.js";
import { FilePreviewCopyButton, prepareFilePreviewCopyText } from "../src/review/FilePreviewCopyButton.js";
import { ForgePullRequestLifecycleBar } from "../src/review/ForgePullRequestLifecycleBar.js";
import { PrLabelPill } from "../src/review/PrLabelPill.js";
import { ResolvedDiffThreadBadge, type PrDiffReviewThread } from "../src/review/ResolvedDiffThreadBadge.js";
import { ReviewThreadCard } from "../src/review/ReviewThreadCard.js";
import { SpreadsheetSheetView } from "../src/review/SpreadsheetSheetView.js";
import { formatPrReviewCommentForChat } from "../src/review/prReviewCommentChat.js";
import {
  SPREADSHEET_MAX_COL_WIDTH,
  SPREADSHEET_MAX_ROW_HEIGHT,
  SPREADSHEET_MIN_COL_WIDTH,
  SPREADSHEET_MIN_ROW_HEIGHT,
  autoFitColumnWidth,
  autoFitRowHeight,
  clampTrackSize,
  createTrackMetrics,
  resizeTrackOverride,
} from "../src/review/spreadsheetTrackSizing.js";
import { resolveNativeLocalDragPath } from "../src/review/useNativeFileDrag.js";

void testDom;

async function withMounted(element: React.ReactElement, run: (host: HTMLDivElement) => Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(element));
    await run(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

test("spreadsheetTrackSizing clamps bounds, computes offsets, and auto-fits cells", () => {
  assert.equal(clampTrackSize("column", 10), SPREADSHEET_MIN_COL_WIDTH);
  assert.equal(clampTrackSize("column", 5000), SPREADSHEET_MAX_COL_WIDTH);
  assert.equal(clampTrackSize("row", 5), SPREADSHEET_MIN_ROW_HEIGHT);
  assert.equal(clampTrackSize("row", 999), SPREADSHEET_MAX_ROW_HEIGHT);

  const colOverrides = resizeTrackOverride({}, 1, 260, "column");
  const metrics = createTrackMetrics(5, 140, colOverrides);
  assert.equal(metrics.offsetOf(0), 0);
  assert.equal(metrics.offsetOf(1), 140);
  assert.equal(metrics.offsetOf(2), 400);
  assert.equal(metrics.totalSize, 140 * 4 + 260);
  assert.equal(metrics.indexAtOffset(399), 1);
  assert.equal(metrics.indexAtOffset(400), 2);

  const cells = {
    A1: "Short",
    A2: "A much longer description value for column auto-fit measurement",
    B2: "Line 1\nLine 2\nLine 3",
  };
  const fitCol = autoFitColumnWidth(cells, 0, 5);
  assert.ok(fitCol > 200 && fitCol <= SPREADSHEET_MAX_COL_WIDTH, `fitCol=${fitCol}`);
  const fitRow = autoFitRowHeight(cells, 1, 2, () => 140);
  assert.ok(fitRow >= 60 && fitRow <= SPREADSHEET_MAX_ROW_HEIGHT, `fitRow=${fitRow}`);
});

test("CsvGrid supports pointer-drag column/row resize, double-click auto-fit, and keyboard reset", async () => {
  const sheet = {
    name: "Metrics",
    cells: {
      A1: "Name",
      B1: "Notes",
      A2: "alpha",
      B2: "Very long spreadsheet cell content that benefits from wider column resizing\nSecond line",
    },
  };
  await withMounted(<CsvGrid sheet={sheet} commented={new Set()} onChoose={() => undefined} />, async (host) => {
    const colHandle = host.querySelector<HTMLElement>('[data-testid="csv-col-resize-0"]')!;
    assert.equal(colHandle.getAttribute("aria-valuenow"), "140");

    // Drag column A wider by +80px
    await act(async () => {
      colHandle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 200 }));
      window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 280 }));
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 280 }));
    });
    assert.equal(colHandle.getAttribute("aria-valuenow"), "220");
    assert.equal(host.querySelector<HTMLElement>('[data-cell="Metrics!A1"]')!.style.width, "220px");

    // Drag row 2 taller by +32px
    const rowHandle = host.querySelector<HTMLElement>('[data-testid="csv-row-resize-1"]')!;
    await act(async () => {
      rowHandle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientY: 100 }));
      window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientY: 132 }));
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientY: 132 }));
    });
    assert.equal(rowHandle.getAttribute("aria-valuenow"), "60");
    assert.equal(host.querySelector<HTMLElement>('[data-cell="Metrics!A2"]')!.style.height, "60px");

    // Double-click column B handle auto-fits wider than default 140px
    const colBHandle = host.querySelector<HTMLElement>('[data-testid="csv-col-resize-1"]')!;
    await act(async () => {
      colBHandle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    assert.ok(Number(colBHandle.getAttribute("aria-valuenow")) > 140);

    // Keyboard Home resets column A back to 140px
    await act(async () => {
      colHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    assert.equal(colHandle.getAttribute("aria-valuenow"), "140");

    // Toolbar Reset sizes clears remaining overrides
    const resetBtn = host.querySelector<HTMLButtonElement>('[data-testid="csv-grid-reset-sizes"]')!;
    assert.ok(resetBtn);
    await act(async () => resetBtn.click());
    assert.equal(rowHandle.getAttribute("aria-valuenow"), "28");
    assert.equal(colBHandle.getAttribute("aria-valuenow"), "140");
    assert.equal(host.querySelector('[data-testid="csv-grid-reset-sizes"]'), null);
  });
});

test("SpreadsheetSheetView resizes XLSX columns and rows with keyboard and reset", async () => {
  const snapshot: ElementSnapshot = {
    kind: "xlsx",
    path: "budget.xlsx",
    sha256: "a".repeat(64),
    sheets: [{ name: "Q1", cells: { A1: "Item", B1: "Total", A2: "Servers", B2: "1200" } }],
  };
  await withMounted(<SpreadsheetSheetView snapshot={snapshot} comments={[]} onChoose={() => undefined} />, async (host) => {
    const colHandle = host.querySelector<HTMLElement>('[data-testid="sheet-col-resize-0"]')!;
    assert.equal(colHandle.getAttribute("aria-valuenow"), "140");
    await act(async () => {
      colHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    assert.equal(colHandle.getAttribute("aria-valuenow"), "156");
    const reset = host.querySelector<HTMLButtonElement>('[data-testid="sheet-reset-sizes"]')!;
    await act(async () => reset.click());
    assert.equal(colHandle.getAttribute("aria-valuenow"), "140");
  });
});

test("ResolvedDiffThreadBadge folds resolved threads into avatar badges and expands with Add to chat", async () => {
  const threads: PrDiffReviewThread[] = [
    {
      id: "t1",
      path: "src/auth.ts",
      line: 42,
      side: "right",
      resolved: true,
      pullRequestNumber: 88,
      comments: [
        { id: "c1", author: "alice", body: "Please check token expiry." },
        { id: "c2", author: "bob", body: "Added expiry check." },
        { id: "c3", author: "carol", body: "Looks good." },
        { id: "c4", author: "dana", body: "Verified." },
      ],
    },
  ];
  const added: string[] = [];
  const reopened: string[] = [];
  await withMounted(
    <ResolvedDiffThreadBadge
      threads={threads}
      onReopen={(id) => reopened.push(id)}
      onAddToChat={({ markdown }) => added.push(markdown)}
    />,
    async (host) => {
      const badge = host.querySelector<HTMLButtonElement>('[data-testid="resolved-diff-thread-badge"]')!;
      assert.equal(badge.getAttribute("aria-expanded"), "false");
      assert.equal(host.querySelector('[data-testid="resolved-diff-thread-panel"]'), null);
      assert.equal(host.querySelectorAll('[data-testid="resolved-diff-thread-avatar"]').length, 3);
      assert.equal(host.querySelector('[data-testid="resolved-diff-thread-avatar-overflow"]')?.textContent, "+1");

      await act(async () => badge.click());
      assert.equal(badge.getAttribute("aria-expanded"), "true");
      assert.ok(host.querySelector('[data-testid="resolved-diff-thread-panel"]'));
      assert.equal(host.querySelectorAll('[data-testid="resolved-diff-thread-comment"]').length, 4);

      const firstAdd = host.querySelector<HTMLButtonElement>('[data-testid="pr-comment-add-to-chat"]')!;
      await act(async () => firstAdd.click());
      assert.equal(added.length, 1);
      assert.match(added[0]!, /PR #88 review comment on `src\/auth\.ts:42` \(right\) by @alice:/u);
      assert.match(added[0]!, /> Please check token expiry\./u);

      const reopenBtn = host.querySelector<HTMLButtonElement>('[data-testid="resolved-diff-thread-reopen"]')!;
      await act(async () => reopenBtn.click());
      assert.deepEqual(reopened, ["t1"]);
    },
  );
});

test("formatPrReviewCommentForChat and ReviewThreadCard format structured quotes cleanly", async () => {
  const formatted = formatPrReviewCommentForChat({
    pullRequestNumber: 19,
    pullRequestTitle: "Fix parser",
    path: "packages/shared/src/parser.ts",
    line: 10,
    endLine: 14,
    side: "LEFT",
    author: "@eve",
    diffExcerpt: "-const x = 1;\n+const x = 2;",
    body: "Guard against null input.\nAdd a test.",
  });
  assert.match(formatted, /^PR #19 \(Fix parser\) review comment on `packages\/shared\/src\/parser\.ts:10-14` \(left\) by @eve:/u);
  assert.match(formatted, /```diff\n-const x = 1;\n\+const x = 2;\n```/u);
  assert.match(formatted, /> Guard against null input\.\n> Add a test\./u);

  const comment: ReviewComment = {
    id: "rc-1",
    taskId: "task-1",
    status: "open",
    body: "Simplify this condition",
    createdAt: 1,
    updatedAt: 1,
    anchor: { kind: "diff", path: "src/index.ts", startLine: 12, quote: "if (a && b)" },
  };
  const sent: string[] = [];
  await withMounted(
    <ReviewThreadCard comment={comment} author="reviewer" onToggleStatus={() => undefined} onAddToChat={(md) => sent.push(md)} />,
    async (host) => {
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="review-thread-add-to-chat"]')!;
      await act(async () => btn.click());
      assert.equal(sent.length, 1);
      assert.match(sent[0]!, /`src\/index\.ts:12`/u);
      assert.match(sent[0]!, /by @reviewer:/u);
      assert.match(sent[0]!, /> Simplify this condition/u);
    },
  );
});

test("PrLabelPill renders hover/focus description metadata when provided and omits it when absent", async () => {
  await withMounted(
    <div>
      <PrLabelPill label={{ name: "security", color: "d73a4a", description: "Requires security team sign-off" }} />
      <PrLabelPill label={{ name: "chore", color: "not-a-color", description: "" }} />
    </div>,
    async (host) => {
      const pills = host.querySelectorAll<HTMLElement>('[data-testid="pr-label-pill"]');
      assert.equal(pills.length, 2);
      const described = pills[0]!;
      assert.equal(described.getAttribute("data-has-description"), "true");
      assert.equal(described.getAttribute("title"), "Requires security team sign-off");
      assert.equal(described.getAttribute("tabindex"), "0");
      assert.match(described.textContent ?? "", /Requires security team sign-off/u);
      assert.ok(described.querySelector('[data-testid="pr-label-color-dot"]'));

      const plain = pills[1]!;
      assert.equal(plain.getAttribute("data-has-description"), "false");
      assert.equal(plain.getAttribute("title"), null);
      assert.equal(plain.getAttribute("tabindex"), null);
      assert.equal(plain.querySelector('[data-testid="pr-label-color-dot"]'), null);
    },
  );
});

test("FilePreviewCopyButton copies bounded preview text with visual confirmation and handles failure", async () => {
  assert.deepEqual(prepareFilePreviewCopyText("hello", 10), { text: "hello", truncated: false, originalLength: 5 });
  assert.deepEqual(prepareFilePreviewCopyText("abcdef", 4), { text: "abcd", truncated: true, originalLength: 6 });

  const written: string[] = [];
  await withMounted(
    <FilePreviewCopyButton
      content="0123456789"
      fileName="notes.txt"
      maxChars={6}
      resetDelayMs={50}
      onWriteClipboard={async (text) => {
        written.push(text);
      }}
    />,
    async (host) => {
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="file-preview-copy-button"]')!;
      assert.equal(btn.getAttribute("data-copy-status"), "idle");
      await act(async () => btn.click());
      assert.deepEqual(written, ["012345"]);
      assert.equal(btn.getAttribute("data-copy-status"), "copied-bounded");
      assert.match(btn.textContent ?? "", /Copied preview/u);

      await act(async () => {
        await new Promise((done) => setTimeout(done, 70));
      });
      assert.equal(btn.getAttribute("data-copy-status"), "idle");
    },
  );

  await withMounted(
    <FilePreviewCopyButton
      content="hello"
      onWriteClipboard={async () => {
        throw new Error("denied");
      }}
    />,
    async (host) => {
      const btn = host.querySelector<HTMLButtonElement>('[data-testid="file-preview-copy-button"]')!;
      await act(async () => btn.click());
      assert.equal(btn.getAttribute("data-copy-status"), "failed");
      assert.match(btn.textContent ?? "", /Copy failed/u);
    },
  );
});

test("useNativeFileDrag and FilePillDragHandle allow local files and refuse remote or traversal paths", async () => {
  assert.equal(
    resolveNativeLocalDragPath({ filePath: "src/app.ts", workspacePath: "/Users/dev/repo" }),
    "/Users/dev/repo/src/app.ts",
  );
  assert.equal(
    resolveNativeLocalDragPath({ filePath: "/Users/dev/repo/README.md", workspacePath: "/Users/dev/repo" }),
    "/Users/dev/repo/README.md",
  );
  assert.equal(
    resolveNativeLocalDragPath({
      filePath: "/repo/a.ts",
      workspacePath: "/repo",
      workspaceIdentity: "remote:ssh:vps:/repo",
    }),
    null,
  );
  assert.equal(
    resolveNativeLocalDragPath({ filePath: "a.ts", workspacePath: "/repo", remoteSessionId: "sess-1" }),
    null,
  );
  assert.equal(
    resolveNativeLocalDragPath({ filePath: "../secret.env", workspacePath: "/Users/dev/repo" }),
    null,
  );

  const dragged: string[] = [];
  const platform = { startFileDrag: (path: string) => dragged.push(path) };
  await withMounted(
    <div>
      <FilePillDragHandle filePath="src/app.ts" workspacePath="/Users/dev/repo" platform={platform} />
      <FilePillDragHandle
        filePath="src/app.ts"
        workspacePath="/Users/dev/repo"
        workspaceIdentity="remote:ssh:box:/Users/dev/repo"
        platform={platform}
      />
    </div>,
    async (host) => {
      const handles = host.querySelectorAll<HTMLElement>('[data-testid="file-pill-drag-handle"]');
      assert.equal(handles.length, 2);
      const localHandle = handles[0]!;
      const remoteHandle = handles[1]!;

      assert.equal(localHandle.getAttribute("data-native-drag-ready"), "true");
      assert.equal(localHandle.getAttribute("draggable"), "true");
      assert.equal(remoteHandle.getAttribute("data-native-drag-ready"), "false");
      assert.equal(remoteHandle.getAttribute("draggable"), "false");

      const localEvent = new Event("dragstart", { bubbles: true, cancelable: true });
      await act(async () => void localHandle.dispatchEvent(localEvent));
      assert.equal(localEvent.defaultPrevented, true);
      assert.deepEqual(dragged, ["/Users/dev/repo/src/app.ts"]);

      const remoteEvent = new Event("dragstart", { bubbles: true, cancelable: true });
      await act(async () => void remoteHandle.dispatchEvent(remoteEvent));
      assert.equal(remoteEvent.defaultPrevented, false);
      assert.deepEqual(dragged, ["/Users/dev/repo/src/app.ts"]);
    },
  );
});

test("ForgePullRequestLifecycleBar gates revert behind confirmation and wires collaboration/discussion/labels", async () => {
  let reverts = 0;
  const collabs: boolean[] = [];
  const discussions: Array<{ id: string; resolved: boolean }> = [];
  const pr = {
    kind: "gitlab" as const,
    host: "gitlab.example.com",
    number: 44,
    title: "Ship parity",
    body: "",
    state: "merged" as const,
    draft: false,
    url: "https://gitlab.example.com/o/r/-/merge_requests/44",
    sourceBranch: "feat",
    targetBranch: "main",
    author: "gina",
    reviewers: [],
    mergeable: null,
    headSha: null,
    updatedAt: null,
    allowCollaboration: false,
    labels: [{ name: "backend", color: "0e8a16", description: "Host service changes" }],
  };
  await withMounted(
    <ForgePullRequestLifecycleBar
      pr={pr}
      actions={["revert", "allow-collaboration", "resolve-discussion"]}
      pending={false}
      onRevert={() => {
        reverts += 1;
      }}
      onToggleAllowCollaboration={(next) => collabs.push(next)}
      onResolveDiscussion={(id, resolved) => discussions.push({ id, resolved })}
    />,
    async (host) => {
      assert.equal(host.querySelector('[data-testid="pr-label-pill"]')?.getAttribute("title"), "Host service changes");

      // Clicking Revert… opens confirmation without invoking onRevert yet
      const revertBtn = host.querySelector<HTMLButtonElement>('[data-testid="forge-pr-revert"]')!;
      await act(async () => revertBtn.click());
      assert.equal(reverts, 0);
      const confirmBtn = host.querySelector<HTMLButtonElement>('[data-testid="forge-pr-revert-confirm-submit"]')!;
      assert.ok(confirmBtn);
      await act(async () => confirmBtn.click());
      assert.equal(reverts, 1);

      // Toggle maintainer edits
      const collabBtn = host.querySelector<HTMLButtonElement>('[data-testid="forge-pr-allow-collaboration"]')!;
      await act(async () => collabBtn.click());
      assert.deepEqual(collabs, [true]);

      // Resolve overview discussion
      const discToggle = host.querySelector<HTMLButtonElement>('[data-testid="forge-pr-discussion-toggle"]')!;
      await act(async () => discToggle.click());
      const input = host.querySelector<HTMLInputElement>('[data-testid="forge-pr-discussion-id"]')!;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "disc-99");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const form = host.querySelector<HTMLFormElement>('[data-testid="forge-pr-discussion-form"]')!;
      await act(async () => form.requestSubmit());
      assert.deepEqual(discussions, [{ id: "disc-99", resolved: true }]);
    },
  );
});
