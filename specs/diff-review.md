# Diff review

## Word- and character-level highlights in diffs (row 2511)

In the lightweight diff preview, a run of removed lines followed by a run of added lines is paired line by line and the
words that differ (longest common subsequence over words, whitespace and punctuation) are wrapped in `data-diff-word-change`
marks. Lines over 2,000 characters or 400 tokens, context lines and unpaired lines get no marks. The
syntax-highlighted variant (`highlighted-lightweight-diff-preview.tsx`) splits each syntax token at those ranges, so a
changed word keeps its token color and still carries the mark.

The full diff renderer (`@pierre/diffs`, used by the Git Changes pane, the preview pane and file artifacts) is
configured with `lineDiffType: "char"`: the exact changed characters inside a changed line are marked, not only the
whole line (for `shipping` → `shippingCost`, only the added `Cost` is marked).
Executed: `cd packages/ui && pnpm exec tsx --test test/lightweightDiffWordHighlight.row2511.test.tsx` -> 4 pass (ranges,
pairing, size cap, rendered marks "slow"/"fast").
Real app: `tests/fixtures/diff-word-highlight-real-app.row2511.mjs` opens the Git Changes pane of a disposable project,
edits one word and reads the rendered diff: the added characters are marked and the rest of the line is not.

## Lazy-boot diff worker pool

`DiffsWorkerPoolProvider` (`packages/ui/src/root/DiffsWorkerPoolProvider.tsx`) stays mounted at `Root` so every
window shares one `@pierre/diffs` Shiki/diffs Web Worker pool, but it spawns **0 Web Workers** on initial mount.
The pool is created lazily on the first consumer request (`useDiffsWorkerPool` from `DiffViewer` or `CodeViewer`,
skipping activation when `disableWorkerPool` is set or highlighting is disabled), syncs theme/render options once
booted, and terminates all workers cleanly when the provider unmounts.

## Unified inline diff-comment and pull-request review loop

Reviewing diffs, leaving anchored comments, steering the agent, and submitting GitHub pull request reviews share one
review-comment source of truth without hidden context-menu-only entry points or duplicate queues.

### Ownership and boundaries

- **Saved review comments:** Owned exclusively by `IReviewCommentService` on the workspace's owning Host
  (`specs/review-feedback.md`), read and mutated in the renderer through `useReviewComments`. `GitPane`,
  `ReviewCommentsPane`, and `SubmitPullRequestReviewDialog` project from this owner without keeping a second queue or
  durable cache.
- **AI review findings:** Owned by `useChangeReviewStore` (`specs/change-review.md`).
- **PR review inline drafts:** Owned in renderer memory by `SubmitPullRequestReviewDialog` (`specs/github-review-draft-comments.md`),
  bound to the head commit SHA captured when the dialog opens (`confirmedHead`).
- **Diff jump coordination:** One workspace-scoped, TTL-bounded renderer event helper (`packages/ui/src/lib/reviewDiffJump.ts`)
  forwards a jump target (`workspaceKey`, `path`, optional `line`, optional `commentId`) to the mounted `GitPane` for
  that workspace; stale requests expire and are dropped.

### Inline hover `+` line-comment trigger

- When commenting is available (`onComment` or `onSaveComment`), `DiffLineContextMenu` supplies `onGutterComment` on
  `DiffViewerLineTracking`.
- `DiffViewer` enables `@pierre/diffs` gutter utility (`enableGutterUtility: true`) and passes a memoized
  `renderGutterUtility` that renders a single accessible Light DOM `+` button (`data-testid="diff-gutter-comment-button"`,
  `aria-label="Add comment on line"`) projected into `@pierre/diffs`'s `gutter-utility-slot` on line hover. Hovering
  moves the slot in Shadow DOM without re-rendering React or invalidating `DiffViewer`'s memoized `options`.
- Clicking `+` opens the existing comment composer dialog (supporting both **Save for later** and **Send to Task**)
  anchored to the hovered line, or to the active single-side line selection if it contains the hovered line. Cross-side
  selections continue to show `CROSS_SIDE_COMMENT_NOTICE` instead of opening the composer.
- The existing right-click `DiffLineContextMenu` flow (`Copy`, `Copy Path`, `Open with`, `Comment…`) remains intact.

### Inline saved-comment annotations in `DiffViewer`

- `GitPane` indexes the open task's saved review comments (`diff` and `code` anchors) by normalized workspace-relative
  path once via `groupReviewCommentsByNormalizedPath` (`packages/ui/src/lib/diffAnnotations.ts`) and passes each file's
  stable array (or `undefined` when a file has none) to `GitPaneChangeCard`.
- `partitionDiffReviewComments` classifies each file's saved comments into inline comments (anchored at `endLine` on
  `additions` or `deletions` when that line is present in the diff's rendered hunks and the rich `DiffViewer` is active)
  and file-level comments (outside visible hunks or in plain-text fallback, rendered above the diff so no comment is
  silently hidden).
- `buildDiffLineAnnotations` merges inline saved user comments and anchored AI review findings (`side: "additions"`)
  into one sorted, deduplicated `lineAnnotations` list keyed by `(side, lineNumber)` with O(1) bucket lookup in
  `renderAnnotation`. When a file has neither inline comments nor inline findings, `lineAnnotations` and
  `renderAnnotation` remain `undefined`, preserving `@pierre/diffs` Shadow DOM memoization and large-diff performance.
- Inline cards clearly distinguish user review comments (`Your comment` badge, status indicator, Resolve/Reopen,
  single-thread **Queue for turn** when open and unsent, and Delete when unsent) from AI review findings (`AI finding`
  badge alongside priority/severity, **Fix**, and **Dismiss finding**).

### Clickable `file:line` jump anchors and single-thread vs. all-thread queueing

- In `ReviewCommentsPane` (both compact list rows and `ReviewThreadCard`) and `ReviewFilesList`, file and `file:line`
  anchors render as clickable buttons when a jump handler is provided.
- Clicking a diff-anchored comment whose file appears in the workspace's Git changes opens or focuses the Git Changes
  pane, switches to the matching source when needed, expands the file, and scrolls the inline comment card (or file)
  into view. Clicking a code/file anchor (or a file not currently in the Git diff) opens the file in the editor/code
  viewer tab at the resolved line (using the re-anchored `resolution.startLine` when `state === "moved"`).
- `selectCommentsToSend` (`packages/ui/src/lib/reviewComments.ts`) and `useReviewComments.send` accept an optional
  `commentIds` allowlist so an individual `ReviewThreadCard`'s **Queue for turn** button queues **only that thread**
  (and compact rows can likewise queue a single open unsent comment).
- When multiple unsent open comments exist, the top-level action in `ReviewCommentsPane` explicitly reads
  **Queue all unsent (N)** (`data-testid="review-comments-send"`) and sends all open unsent comments.

### Importing saved review comments into PR review submission

- `SubmitPullRequestReviewDialog` surfaces open saved `diff`/`code` workspace review comments for the active task
  (received from `GitPane` or loaded from `reviewCommentService.list` under the dialog's owner/lifetime guard).
- `planSavedReviewCommentImport` (`packages/ui/src/git-action-menu/importSavedReviewComments.ts`) maps eligible comments
  to GitHub inline drafts (`deletions` → `LEFT`, `additions`/`code` → `RIGHT`, `line = max(startLine, endLine)`),
  verifying each target against `parsePullRequestReviewDiff` hunks, deduplicating against already-staged drafts, and
  enforcing `GITHUB_REVIEW_INLINE_COMMENT_MAX_COUNT` and `GITHUB_REVIEW_BODY_MAX_LENGTH`.
- **Head-SHA staleness validation:** If the loaded diff's `headSha` or the pull request's current `headSha` differs from
  the dialog's frozen `confirmedHead`, import is refused (`staleHead: true`) and the dialog warns the user to reopen
  Review against the latest commit.
- **Unmatched-comment flagging:** Comments whose file is not in the PR diff, whose file has no commentable patch, whose
  line falls outside PR diff hunks, whose body exceeds GitHub limits, or that exceed the inline comment ceiling are
  flagged visibly with their path, line, and reason instead of being silently dropped or sent as invalid targets.
- Clicking **Import saved comments (N)** stages only local in-dialog drafts; posting still requires explicit review-body
  validation and the two-step confirmation flow.

### Failure semantics and migration boundary

- Adds no storage schema, IPC channel, or wire-protocol migration.
- Rejected single-thread or bulk sends leave comments unsent (`specs/review-feedback.md`, "Rejected sends").
- Failed PR review posts retain all imported and manually staged drafts inside the dialog.
