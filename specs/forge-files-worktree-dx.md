# Forge, File Preview, Spreadsheet, Finder Drag, and Worktree DX

This specification defines Orvlet's local-first ergonomics across GitLab merge request lifecycle actions, pull-request review surfaces, resizable CSV/XLSX spreadsheets, file-preview copying, native Finder drag from file pills, per-request worktree sparse checkout, and optional `ghq`-style repository cloning.

Related specifications: `specs/standalone-desktop.md`, `specs/source-control-forges.md`, `specs/worktrees.md`, `specs/repository-clone-and-discovery.md`, `specs/csv-table-viewer.md`, `specs/file-preview.md`, and `specs/native-desktop-edges.md`.

## Ownership and boundaries

- **Host-owned operations.** Every GitLab API write, Git sparse-checkout command, and repository clone runs in the Local Host (`packages/services/src/git/`). Remote workspace identities (`workspaceIdentity?.trim() || workspacePath`) are never coerced into local filesystem paths.
- **No fabricated auth or background polling.** GitLab writes use the user's configured per-host auth precedence (`saved-token`, opt-in `env-token`, or `glab` CLI) and run only after an explicit user click/confirmation.
- **Main-owned OS drag.** Native Finder drag executes only in Electron Main (`packages/desktop/src/main/desktopFileDrag.ts`), invoked through `IPlatformService.startFileDrag`. Remote workspaces and missing or non-regular paths are refused.
- **UI component boundaries.** PR review diff/thread/label enhancements live under `packages/ui/src/review/`. Composer file-pill Finder drag lives in self-contained hooks/components (`useNativeFileDrag.ts`, `FilePillDragHandle.tsx`) without modifying unrelated composer or cross-project list internals.
- **Design tokens (`DESIGN.md`).** All new UI uses `text-ui-base`, `text-ui-sm`, and `text-ui-xs` typography; semantic surfaces (`bg-background`, `bg-card`, `bg-surface`, `bg-surface-hover`, `bg-menu-hover`, `bg-tooltip`), semantic text (`text-foreground`, `text-foreground-subtle`, `text-foreground-subtlest`, `text-primary`, `text-success`, `text-destructive`), semantic borders (`border-border`, `ring-ring`), and standard radius hierarchy (`rounded-lg`, `rounded-md`, `rounded-full` strictly for avatar circles and label pills).

## 1. GitLab Merge Request Lifecycle Parity

Companion helper `packages/services/src/git/forge/gitlabMergeRequestLifecycle.ts` and provider integration in `packages/services/src/git/forge/gitlabProvider.ts`, exposed via `ForgeService` and `IGitService`:

- **Transport.** Token-authenticated sessions (`saved-token` or opt-in `env-token`) call GitLab REST API v4 (`<origin><subPath>/api/v4/...`) through `ctx.fetch` (`PRIVATE-TOKEN` header). CLI-authenticated sessions call `glab api` through `ctx.run` with argument arrays and stdin JSON (zero shell interpolation). All error bodies are redacted via `redactForgeSecrets` before leaving the Host.
- **Write-confirmation boundary.** None of `revertMergeRequest`, `resolveOverviewDiscussion`, or `setAllowCollaboration` ever runs automatically on mount, refresh, or background sync. Each requires an explicit user action; destructive or branch-creating operations (`revertMergeRequest`) require explicit confirmation in the UI before invoking the service.
- **`revertMergeRequest` (`forgeRevertPullRequest`).**
  - Reads the MR (`GET /projects/:id/merge_requests/:iid`) before writing. Refuses with code `"invalid"` if the MR state is not `"merged"`.
  - Calls `POST /projects/:id/merge_requests/:iid/revert` (with optional `branch` name). When a GitLab server returns `404` or `405` (no direct MR-revert endpoint), falls back to GitLab's branch-and-MR revert sequence: verifies a single revertible commit (`merge_commit_sha` / `squash_commit_sha` / sole MR commit), creates `revert-<sha8>` from `target_branch`, calls `POST /projects/:id/repository/commits/:sha/revert`, and opens a revert MR (`remove_source_branch: true`). If commit revert or MR creation fails (for example on merge conflict), deletes the temporary revert branch (`DELETE /projects/:id/repository/branches/:branch`) and reports a clear English conflict/failure message.
- **`resolveOverviewDiscussion` (`forgeResolveDiscussion`).**
  - Resolves or unresolves non-diff overview discussions alongside diff threads via `PUT /projects/:id/merge_requests/:iid/discussions/:discussion_id` with `{ resolved: boolean }`.
  - Validates `discussionId` (non-empty safe identifier) and reports missing (`404`), forbidden (`403`), or non-resolvable (`400`/`422`) discussions cleanly without mutating unrelated threads.
- **`setAllowCollaboration` (`forgeSetAllowCollaboration`).**
  - Toggles fork maintainer edits via `PUT /projects/:id/merge_requests/:iid` with `{ allow_collaboration: boolean }`.
  - Refuses closed/merged MRs before writing and surfaces GitLab validation errors (e.g. non-fork MR or insufficient permissions) cleanly.

## 2. PR Review UX Enhancements (`packages/ui/src/review/`)

- **Folded resolved diff-line thread badges (`ResolvedDiffThreadBadge.tsx`).**
  - Resolved PR review threads anchored to a diff line fold by default into a compact pill button displaying deduplicated participant avatar circles (up to 3 initials/images plus overflow count) and a resolved indicator (`aria-expanded="false"`).
  - Clicking or activating the badge expands the full resolved conversation inline (`aria-expanded="true"`), keeping active diff lines uncluttered. Re-clicking folds it back while preserving any mounted state/draft when requested.
- **Add PR review comment to chat (`prReviewCommentChat.ts`).**
  - `formatPrReviewCommentForChat` formats a deterministic, structured Markdown quote containing optional PR number/title, file path and line (or range/side), author login, optional diff snippet, and blockquoted comment text.
  - Wired as an explicit **Add to chat** action on PR review comments and `ReviewThreadCard` / `ResolvedDiffThreadBadge`, dispatching to the active task composer (unsent, via `sendTextToTaskComposer` or caller callback) and never submitting automatically.
- **Label description hover tooltips (`PrLabelPill.tsx`).**
  - Renders forge PR labels as compact rounded pills using semantic tokens (optional validated 6-hex label color tint).
  - When a label carries a non-empty `description`, wraps the pill in Orvlet's `Tooltip` (`TooltipTrigger` / `TooltipContent`) and includes screen-reader text (`sr-only`) plus keyboard focusability (`tabIndex={0}`) so hover and keyboard users both see the description. Labels without a description render without an empty tooltip.

## 3. Resizable CSV/XLSX Spreadsheets, File-Preview Copy Button & Native Finder Drag

- **Resizable CSV/XLSX grid (`spreadsheetTrackSizing.ts`, `CsvGrid.tsx`, `SpreadsheetSheetView.tsx`).**
  - Replaces hardcoded `28px` row height and `140px` column width with pure prefix-sum track sizing (`createTrackSizingState`, `resizeTrack`, `autoFitColumnWidth`, `autoFitRowHeight`, `visibleTrackRange`).
  - Bounds: columns `48px`–`640px` (default `140px`), rows `22px`–`240px` (default `28px`).
  - Interactive pointer-drag handles on column header edges and row gutter edges update widths/heights smoothly without disturbing cell selection.
  - Double-clicking a resize handle auto-fits that column or row to its populated cell content (clamped to bounds).
  - Keyboard accessibility: resize handles are focusable (`role="separator"`, `aria-orientation`, `aria-valuenow`/`aria-valuemin`/`aria-valuemax`), supporting Arrow keys (`+/-16px` columns, `+/-8px` rows), `Shift+Arrow` (`+/-48px`/`+/-24px`), `Home`/`Delete`/`0` to reset that track, plus a toolbar **Reset sizes** button whenever any track is customized.
  - Shared by `CsvGrid` (CSV/TSV virtualized grid) and `SpreadsheetSheetView` (multi-sheet XLSX grids in `ElementFeedbackViews.tsx`).
- **File-preview Copy button (`FilePreviewCopyButton.tsx`, wired in `PreviewPane.tsx`).**
  - Copies text file content or bounded preview text (capped at `FILE_PREVIEW_COPY_MAX_CHARS = 256 * 1024` characters with an explicit bounded truncation notice) to the clipboard via `navigator.clipboard.writeText`.
  - Shows clear visual confirmation ("Copied" with check icon for 2 seconds, `aria-live="polite"`) and reports clipboard refusal without crashing.
  - Hidden/disabled for binary or empty previews.
- **Native Finder file drag from file pills (`useNativeFileDrag.ts`, `FilePillDragHandle.tsx`, `desktopFileDrag.ts`).**
  - Renderer hook `useNativeFileDrag` validates that the workspace is local (no `workspaceIdentity` remote marker and no `remoteSessionId`), the path is an absolute local path without NUL/control characters or `..` traversal segments, and `IPlatformService.startFileDrag` is available before calling `preventDefault()` and triggering OS drag on `dragstart`.
  - `FilePillDragHandle` provides a self-contained draggable file pill surface wired to `useNativeFileDrag` without editing `ChatComposer` internals.
  - Main-process `startFileDrag` (`packages/desktop/src/main/desktopFileDrag.ts`) strictly validates the payload: rejects non-strings, NUL/control characters, non-absolute paths, paths with `..` segments, missing files, broken symlinks, and non-regular files (directories/FIFOs/sockets) using `lstat` + `stat`/`realpath` before invoking `event.sender.startDrag`.

## 4. Worktree `sparseCheckout` & Optional `ghq`-Style Clone Layout

- **Worktree `sparseCheckout` (`packages/services/src/git/worktreeService.ts`, `packages/shared/src/git.ts`).**
  - Extends `GitWorktreeCreateRequest` with optional `sparseCheckout?: string[]` (per-request cone patterns).
  - Explicit `sparseCheckout` patterns are validated before creating any worktree using `validateWorktreeSparsePaths` (rejects absolute paths, `..`, `.`, leading `-`, empty segments, `.git`, glob/shell metacharacters `*?[]\!`, control chars, and > 50 entries) — throwing `GitWorktreeRequestError` on any invalid path.
  - When explicit `sparseCheckout` is supplied (and `sparseCheckoutDisabled` is not true), it takes precedence over `preferences.sparsePaths`.
  - Applies cone mode inside the newly created `--no-checkout` worktree via hardened Git argument arrays (zero shell interpolation):
    1. `git sparse-checkout init --cone`
    2. `git sparse-checkout set -- <validated-paths...>`
    3. `git read-tree -mu HEAD`
  - On failure, disables sparse checkout (`git sparse-checkout disable`), restores the full checkout (`git read-tree -mu HEAD`), drops `metadata.sparsePaths`, and reports `status: "failed"` clearly.
- **Optional `ghq`-style clone layout (`packages/shared/src/cloneLayout.ts`, `packages/services/src/git/repositoryClone.ts`, `packages/ui/src/repositories/CloneRepositoryDialog.tsx`).**
  - Extends `CloneRepositoryRequest` with optional `layout?: "flat" | "ghq"` (defaults to `"flat"`).
  - Pure resolver `resolveGhqClonePath(cloneRoot, url)` validates `cloneRoot` (absolute, no control chars, no leading `-`) and `url` (via `validateCloneUrl`, accepting HTTPS, `ssh://` with optional port, and SCP `user@host:owner/repo.git`, including nested GitLab subgroups).
  - Computes deterministic path `<cloneRoot>/<hostname>/<owner>[/<subgroup>...]/<repo>` (lowercase hostname without port, `.git` suffix stripped).
  - Strictly refuses any path traversal (`..`, `.`), empty or option-like (`-...`) segments, control characters, backslashes, or resolved paths escaping `cloneRoot`.
  - In `repositoryClone.ts`, when `layout === "ghq"`, `request.destination` is the clone root directory (must exist and be a directory), intermediate `<host>/<owner>` directories are created under it before spawning `git clone -- ...`, and failed/cancelled clones remove only the repository directory they created (leaving pre-existing root/ancestor directories intact).

## Verification

- Unit tests covering:
  - GitLab `revertMergeRequest`, `resolveOverviewDiscussion`, and `setAllowCollaboration` with a mock HTTP client (`ctx.fetch`) and error/conflict/unmerged edge cases.
  - Worktree per-request `sparseCheckout` cone application and path-traversal / flag-injection refusal on a real temporary Git repository.
  - `ghq` clone path resolver (HTTPS, SSH, SCP, explicit ports, GitLab subgroups, traversal refusal) and real temporary bare-repo clone with `layout: "ghq"`.
  - `CsvGrid` & `spreadsheetTrackSizing` column/row drag resize, min/max clamping, double-click auto-fit, and keyboard reset.
  - `ResolvedDiffThreadBadge` avatar folding/expansion, `formatPrReviewCommentForChat` + Add-to-chat dispatch, `PrLabelPill` description tooltip, `FilePreviewCopyButton` copy + bounded truncation + confirmation state, and `useNativeFileDrag` + `desktopFileDrag` local/remote/missing path validation.
- Gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`, `node scripts/check-workspace-freshness.mjs`.
