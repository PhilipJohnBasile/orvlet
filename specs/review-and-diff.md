# Review pane and diff ergonomics

## Goal

The Review side pane (the Git pane) and the file viewer let a user review changes precisely: stage, unstage or revert single hunks or selected lines, track which files were reviewed, hide generated files, jump between files, go to a line, see who last changed a line, and copy paths and patches. Nothing is written to the repository without an explicit user action, and a revert is confirmed first and can be undone.

## Ownership

- The **Host** that owns the workspace (the window's local Host, or the remote Host for a remote workspace) runs every Git operation: hunk stage/unstage/revert, revert undo and blame. It is implemented by `packages/services/src/git/hunkService.ts` (patch construction in `packages/services/src/git/hunkPatch.ts`, blame parsing in `packages/services/src/git/blame.ts`) and exposed through `IGitService` (`applyHunks`, `undoHunkRevert`, `getBlame`). The UI reaches it through the workspace's own `gitService`, so a remote workspace's hunks are applied by the remote Host. Main owns no review state.
- Git is invoked with an argument array (`spawn`, no shell) through the existing Git command provider. Patches are written to a private temporary file (mode 0600 in a fresh `mkdtemp` directory, removed afterwards) and passed to `git apply` by path. All I/O is asynchronous.
- Review UI state (viewed marks, filter toggle) belongs to the renderer and is stored per viewer in browser storage; it is a convenience, never repository state.

## Scopes

The pane's source menu chooses what it shows. Every scope reads through the workspace's own services
(a remote workspace's Host and agent), and the three read-only scopes below never stage, revert or
write anything.

| Source | Shows | Read from |
| --- | --- | --- |
| Unstaged | working tree against the index (with untracked and conflicted files) | Host Git status and diff, as before |
| Staged | index against `HEAD` | Host, as before |
| All branch changes | the branch against its default base (upstream, else the default branch) | Host branch comparison, as before |
| All branch changes, **Compare with** `<base>` | `<base>...HEAD`: the branch's commits since its merge base with the chosen branch, tag or commit | `IGitService.getRevisionReviewDiff({ target: "<base>...HEAD" })` |
| **One commit** | the selected commit against its first parent (a root commit against the empty tree) | `getRevisionReviewDiff({ target: <hash> })`; the picker lists the newest 100 commits of the branch comparison (`getReviewBranchCommits`, `merge-base..HEAD`, newest selected first) |
| **Last turn** | the files the agent changed in the task's last agent turn, with their hunks | the task's conversation projection and the `v4/conversation/fileChanges` query of that turn (the same data as the turn's Changes card), including files changed by shell commands (see "Shell-inclusive turn receipts") |

- **Compare with** is a field under the source menu when All branch changes is selected. It lists
  branch names from the repository's refs; it applies on Enter or when the field loses focus, and
  **Default base** returns to the Host's default comparison. The revision rules of `/review` apply
  (`specs/multi-agent-commands.md`): validated characters, `rev-parse --verify`, nothing fetched.
- The One commit picker reads the same comparison as All branch changes: the Host resolves the
  comparison base (the chosen branch, tag or commit, else the upstream, else the default branch) and
  lists `merge-base(base, HEAD)..HEAD`, once, newest first. It keeps at most 100 commits and says
  "Showing latest 100 commits" when the range is longer. A merge commit is reviewed against its
  first parent; a root commit is reviewed against the empty tree. A commit selected from a host link
  that is not in the list is still shown as one entry, so the chosen scope is never invisible.
- The read-only scopes carry their patches with the dataset, so files open without another Host
  request; image diffs and hunk staging are not offered there. The resolved label ("changes in
  main...HEAD", "commit 1a2b3c4 (Fix the parser)", "the agent's last turn") is shown under the menu,
  failures as an error line, and the scope is read again when the pane refreshes.
- **Totals and comparison base.** The read-only scope labels and file/add/delete totals come from the
  selected Host-resolved dataset, never from the unstaged or staged datasets. For a branch
  comparison the displayed base is the Host's resolved merge base (the branch name plus the short
  merge-base commit); a commit scope shows its parent (or the empty tree). The totals are computed
  from that comparison's files, so they agree with what the list and the progress counter show.
- **Commit links from supported hosts.** A commit address from a supported forge (GitHub, GitLab,
  Bitbucket, Forgejo/Gitea, Azure DevOps or GitCafe, including a self-hosted host the workspace uses)
  is intercepted only for an unmodified primary click. The active workspace Host resolves the commit
  in that workspace on any branch; a locally available commit opens the One commit scope and still
  compares it with its first parent. A commit that is unavailable locally opens its enclosing pull or
  merge request when the address identifies one (for example GitHub's
  `/pull/<n>/commits/<sha>`); otherwise the existing external-link route handles the original
  address. Command/Ctrl-click, Shift/Alt-click and the link's context menu keep their normal link
  behavior. This routing only reads the commit object: it never fetches, checks out or merges
  repository state based on a filesystem path. The app forwards a workspace-scoped request to the
  pane, which owns commit selection and ignores a request from another workspace or a stale click.
  Project identity and the selected repository folder are distinct: link qualification and pane
  reads use the same selected repository, and changing folders invalidates pending resolution.
- **Git edge cases.** Every read-only Git command used by these scopes fixes the settings a user's
  Git configuration could otherwise change: `diff.relative=false` with an explicit `--relative`
  limit to the workspace folder, `diff.suppressBlankEmpty=false`, `--submodule=short`,
  `--ignore-submodules=none`, `--no-ext-diff`, `--no-textconv`, `--find-renames`, and the `a/`/`b/`
  patch prefixes. A sparse check-out does not hide committed paths, a nested repository is listed
  only when it is a tracked path and never as thousands of untracked files, submodule pointer changes
  keep their short summary, and `diff.relative` in the user's configuration changes nothing. The
  commit range reads objects only, so untracked-file counts never affect it; a very large untracked
  set cannot overflow the picker request.
- **Last turn** uses the task the pane belongs to (`taskId`). The last agent turn is the newest
  `turnHeader` row that is not control-only (a workflow launch is skipped). A turn without recorded
  file changes, or whose changes were reverted, shows an empty list. File-tool changes are recorded
  by checkpoints (`specs/checkpoints.md`); edits made by shell commands, formatters and generators
  are added from the turn's worktree trees (below). Without a task the scope is empty.
- Ownership: the Host owns Git, the agent runtime owns the turn's recorded changes, the renderer
  only projects them (`packages/ui/src/GitPane/reviewScopes.ts`, `useReviewScopes.ts`).

## Shell-inclusive turn receipts

A turn's change summary (the turn's Changes card such
as "3 files changed +27 -4" with Review, and the Last turn scope) is the union of its file-tool
changes and a comparison of two worktree snapshots.

- **Capture.** When a main turn starts (not a subagent turn, not a local command such as `/cd`,
  `/compact` or a private `!!` command) and after its successful turn completion, the Host that owns
  the workspace captures the worktree as a Git tree object. The capture is the contained
  temporary-index capture of the interrupted-turn snapshots (`specs/interrupted-turns.md`, "Working-tree
  snapshots and Restore files"): a private copy of the index in a temporary folder, the hardened Git of
  `specs/git-hardening.md`, no attributes or filters, no repository-configured programs, ignored files
  left out, the same size and count budgets. Only `write-tree` runs: HEAD, the real `.git/index`, the
  reflog and every ref are untouched, and no commit object is created. The two tree ids are stored in
  the turn's summary (`shell.startTree`, `shell.endTree`, with `shell.root` and `shell.scope`), so they
  persist with a turn-scoped `TurnFileChangesCaptured` receipt. Owner and lease routing is unchanged.
  The start capture is awaited before the first model request (at most 10 seconds). The final capture
  runs asynchronously after settlement (`specs/runtime-scaling.md`). File-tool totals appear immediately
  in `ModelComplete`. A follow-up turn (including an external-agent turn), a rewind, or shutdown
  supersedes an unfinished shell capture so later or rewound edits cannot enter the earlier receipt.
  Existing `ModelComplete` shell summaries remain readable.
- **Union.** `git diff` of the two trees (limited to the project folder) lists added, modified and
  deleted paths with added/removed line counts (binary files count as 0/0). A path that a file tool
  also recorded keeps the file-tool entry and numbers (listed once; later shell edits to such a path
  are not added to its counts). Every other path becomes an item with `origin: "shell"`. Files inside
  the task scratch folder are skipped.
- **Pulled-in paths are left out** (row 3046). Each capture also records the worktree's `HEAD`
  commit. When `HEAD` moved during the turn (a pull, merge, rebase or checkout the turn ran), a
  changed path whose start-tree entry equals the old `HEAD` tree's entry and whose end-tree entry
  equals the new `HEAD` tree's entry — the working tree was clean for that path against both
  commits — changed only because `HEAD` moved, so it is not listed as a shell change. A pulled-in
  path the turn then edited further no longer equals the new `HEAD` entry and stays listed. The
  complete branch diff (row 2058) is unchanged: it still shows every path since the fork point.
- **Display.** The Changes card puts a "Shell" label on shell-origin files and counts them in its
  totals. The Last turn scope lists them with their hunks (read from the two trees by the Host's
  `v4/conversation/fileChanges` query, read-only) and says "including N files changed by shell
  commands" in its label. Undo on the card still reverts file-tool edits only.
- **Fallback.** When the folder is not in a Git work tree, Git is missing, the repository configuration
  names programs Git would run, or a capture fails, the turn keeps today's file-tool-only summary and
  records `shell.status: "unavailable"` with the reason; the card shows "Shell edits not tracked" (the
  card exists only when at least one file changed) and the Last turn label says "(shell edits not
  tracked)". Without a snapshot port (not a Host-built runtime) nothing changes.
- **Known limits.** Edits by other turns or tasks running in the same worktree during the turn, and
  edits the user makes meanwhile, cannot be told apart and are listed as shell-origin files; ownership
  is not guessed. A path both a file tool and a command changed shows the file tool's numbers only.
  Gitignored files, files over the snapshot budget and paths outside the project folder are not
  compared. The trees are unreferenced objects: Git's normal garbage collection removes them after
  its grace period, after which the file list and counts remain but hunks are empty. Remote workspaces:
  the capture runs in the runtime on the Host that owns the workspace, and the query is answered by
  that Host; the workspace identity rule (`workspaceIdentity?.trim() || workspacePath`) is unchanged.

## Hunk and line operations

- The Host never trusts a patch from the renderer. A request names the file, the diff it was looking at (`source`: `unstaged` or `staged`), the hunks by their header coordinates plus a fingerprint of the hunk text, and optionally a subset of line indices inside each hunk. The Host recomputes the diff itself (`git diff [--cached] --no-color --no-ext-diff --find-renames -U3 -- <path> [<original path>]`), finds each requested hunk by header and fingerprint, and builds the patch. If any hunk is missing or its fingerprint differs, nothing is applied and the result is `stale` ("The file changed after the diff was loaded. Refresh and try again.").
- **Stage** (source `unstaged`): `git apply --cached --whitespace=nowarn <patch>`. Unselected `-` lines become context and unselected `+` lines are dropped.
- **Unstage** (source `staged`): `git apply --cached -R --whitespace=nowarn <patch>`. For a reversed application unselected `+` lines become context and unselected `-` lines are dropped.
- **Revert** (source `unstaged` only): `git apply -R --whitespace=nowarn <patch>` against the working tree, with the same reversed selection rule. Reverting staged content is not offered; the user unstages first. Every revert runs `git apply --check` first.
- Hunk headers are recounted after selection. `\ No newline at end of file` markers follow the line they belong to and are dropped with it.
- **New and deleted files.** A whole-file selection keeps the `new file mode` / `deleted file mode` headers. A partial selection of a new file is sent as a modification of the path. A partial selection of a deleted file is refused (`refused`: "Select the whole deletion, or unstage/revert the whole file.").
- **Renames.** Hunks of a renamed file are applied as a modification of the new path; the rename itself is never undone by a hunk operation (use file-level unstage for that).
- **Untracked, binary, conflicted and truncated files** have no hunk operations; the UI offers the whole-file actions only.
- **Results.** `{ status: "applied", undoToken? }`, `{ status: "stale", message }`, `{ status: "conflict", message, detail }` (Git refused the patch; `detail` is Git's stderr), `{ status: "refused", message }`, `{ status: "not-repository", message }`. No operation is retried or forced (`--3way`, `--reject` and `--unidiff-zero` are never used).
- **Revert confirmation and undo.** The UI asks for confirmation naming the file and the number of lines that will be discarded from the working tree. After a successful revert the Host keeps the applied patch in memory under an opaque `undoToken` (at most 20 entries per Host, 30 minutes, discarded on Host restart) and the UI shows a toast with **Undo**. `undoHunkRevert({ workspacePath, undoToken })` runs `git apply --check` and then `git apply` of the same patch against the same repository; if the file changed so the patch no longer applies, the result is `conflict` and nothing is written. The workspace checkpoint service is not used because it snapshots the whole workspace, while a hunk revert touches one file.
- After any write the Host invalidates its cached status and the UI refreshes the pane.

## Review ergonomics (Review pane)

- **Viewed marks.** Each file row has a "Viewed" checkbox. A mark is stored under the key `orvlet-review-viewed:<task key>` where the task key is the active task id, or `workspace:<workspaceIdentity?.trim() || workspacePath>` when no task is active, and records the diff source, the path and a content fingerprint of that file's diff (FNV-1a over the patch text, plus the `+`/`-` counts). A mark counts only while the current fingerprint matches, so a file that changes again is automatically unviewed. At most 500 marks per key are kept (oldest dropped). Viewing a file collapses its diff.
- **Viewed marks on a pull request (row 3185).** In the **All branch changes** source of a branch with an open GitHub pull request, a file's mark mirrors GitHub's own per-file viewed state (`getPullRequest` then `getPullRequestReviewFiles`, read each time the source is shown): `VIEWED` is viewed, `UNVIEWED` is not, `DISMISSED` (GitHub reset the mark because the file was pushed to) shows as Changed and does not count. Toggling the file's Viewed box calls `setPullRequestFileViewed` once; a refusal is shown in the toolbar note and changes nothing locally or on GitHub; a viewed file collapses. The toolbar note says "Viewed marks sync with GitHub (pull request #N)". With no open pull request, on another host, or when the pull request cannot be read, marks are the local fingerprinted marks above and the note says "Viewed marks are stored on this Mac only." Marks persist across commit scoping because GitHub keeps them per file, not per commit.
- **Progress.** The toolbar shows "`<viewed>` of `<total>` viewed" for the visible files of the current source.
- **Expand / collapse all.** Several files can be expanded at once. "Expand all" opens at most 30 files (the first 30 visible) to keep rendering bounded; "Collapse all" closes every file.
- **Generated files filter.** "Hide generated files" hides files matching: lock files (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb`, `bun.lock`, `Cargo.lock`, `Gemfile.lock`, `poetry.lock`, `composer.lock`, `go.sum`, `Package.resolved`, `Podfile.lock`, `flake.lock`, `uv.lock`), minified and map files (`*.min.js`, `*.min.css`, `*.map`), build output directories (`dist/`, `build/`, `out/`, `.next/`, `coverage/`, `node_modules/`, `vendor/` as any path segment), `*.generated.*`, `*.g.dart`, `*.pb.go`, `*_pb2.py`, and files whose loaded diff contains an `@generated` or `DO NOT EDIT` marker in the first 20 changed lines. The toggle shows how many files are hidden. It is on by default and remembered per viewer.
- **Jump to file.** A "Jump to file" menu lists the visible files with their viewed state; choosing one scrolls to it and expands it.

## Keep triage (Review pane)

Row 2030. Every hunk of a file in every source offers **Keep** and **Ask agent**; in Unstaged and Staged they sit beside **Stage / Unstage** and **Revert**. In the read-only scopes (One commit, All branch changes, Last turn) Keep is triage, not a file change: the hunks are parsed from the file's loaded patch and only Keep and Ask agent are offered, with the same content-hash keys, the same "n of N reviewed" counter and J / V.

- **Ask agent.** Opens a short prompt field under the hunk. Send posts one message to the pane's task through the same steer path as diff comments and the conflict view (`sendSteerTextToTask`, `requestedDelivery: "guide"`): "Question about a change in `<path>`", a `diff` block with the hunk header and its removed and added lines, then the user's question (`packages/ui/src/GitPane/hunkAsk.ts`). The field closes after an accepted send; a refusal shows a warning toast and keeps the text. With no task (plain Git scope) the button is disabled with the tooltip "Open a task to ask the agent about a hunk".

- **Key.** A kept mark is keyed by the SHA-256 (WebCrypto, `sha256Hex`) of the JSON `[path, removed lines, added lines]` of the hunk. Line numbers and context lines are not part of the key, so a hunk that shifts keeps its mark, while any edit to the hunk's removed or added text, or a different path, gives a different key. Implemented in `packages/ui/src/GitPane/reviewKeeps.ts`.
- **Storage.** Marks are stored beside the viewed marks, scoped the same way (`orvlet-review-kept:<task key>` with the same task key, `sourceId` and path keys), in the renderer's browser storage with the same lifetime; at most 500 files. When a file's hunks are read again (the pane refreshes or the agent edits the file), keys no longer among the file's current hunks are pruned, so a re-edited hunk loses its mark.
- **Toggle.** Keep toggles; a kept hunk shows **Kept** with an **Undo** hint and clears on the next click. Keeping the last un-kept hunk of a file marks the file viewed through the existing viewed mechanism (fingerprinted, collapses the file); un-keeping a hunk of a viewed file un-views the file.
- **Counter.** The toolbar shows "`n` of `N` reviewed": `N` is the number of hunks of the files in the current scope (hunks are read from the Host for up to 40 files; a file whose hunks are not read yet counts as one hunk), and `n` is the kept hunks plus every hunk of files marked viewed. **Next unreviewed** (and **J**) opens the next hunk, in file and hunk order, that is neither kept nor in a viewed file, scrolls it into view and focuses it; it wraps and says so when everything is reviewed.
- **Keys.** Inside the Review pane, **J** goes to the next unreviewed hunk and **V** toggles viewed for the focused file (the file whose row holds focus, or the file of the hunk J last reached). Both are ignored with a modifier key and while typing in an input, textarea, select or editable element. They are pane-scoped, so they are listed in a "Review pane" section of Help > Keyboard Shortcuts instead of the global registry.

V keeps focus on the file row after it collapses the file, so a second V undoes the first.

Executed (row 2030, 2026-10-26, branch `work/tr-2030`; exact commands and counts in `docs/parity-workstreams/receipts/thinkrail-20261026/row2030/README.md`):
- `packages/ui/test/reviewKeeps.row2030.test.ts` 7 of 7 (key stability and path scoping, pruning, last hunk viewed, un-keep un-views, counter math, next unreviewed, storage, key filter).
- `packages/ui/test/reviewKeeps.pane.row2030.test.tsx` 1 of 1 (real GitPane with a fake Host: Keep beside Revert, counter, viewed link, J, V, ignored in inputs).
- `packages/ui/test/reviewKeeps.askAndScopes.row2030.test.tsx` 3 of 3 (ask message text; read-only hunks offer only Keep and Ask agent with the same keys; Ask disabled without a task, sends hunk and question with one).
- Real Electron run: `lane.sh app tr2030 -- node --import tsx tests/fixtures/review-keep-real-app.row2030.mjs` PASSED, 9 checks (scripted loopback model rewrites a tracked file; Review pane 0 of 2; Keep, J, V, composer typing ignored, Last turn scope with Keep and Ask but no Revert, Ask agent received by the scripted model, last Keep marks the file viewed). Receipt `electron-receipt.json`.

Not run: remote (SSH/Tunnel) workspaces; a real (non-scripted) model; the counter beyond 40 files per scope.

## Guide rail (Review pane)

Row 2029. A finished review can carry the reviewer's reading order, and the Review pane then shows a guide rail above the findings card.

- **Reading order.** The change reviewer is asked for `readingOrder`: the changed files in the order a human should read them, each `{path, why}` (paths as in the diff, each at most once). The strict plan-step verdict (specs/plan-step-review.md) already carries the same optional field. The manual answer parser keeps valid steps in order, skips an invalid step, an empty path and a repeated path, caps the list at 30 and never fails the answer because of it (`normalizeChangeReviewReadingOrder`, `packages/shared/src/change-review.ts`). With parallel reviewers the first reviewer that gave an order supplies it. The result and the change review store entry carry it (`readingOrder`, `summary`); a plan-step entry takes the order and summary of its newest finished step review that gave one.
- **Rail.** `ReviewGuideRail` shows the verdict (computed from the open findings' priorities, never taken from the model, "Changes requested - 1 P1"), the reviewer's summary, and the numbered steps with each step's reason and its open-finding count. It is shown for the manual review's entry, else for the plan-step entry, and only when a reading order exists. The model is `packages/ui/src/lib/reviewGuideRail.ts`, the state `useReviewGuideRail`.
- **Walk.** **Start** goes to the first step; **Next (N)** and **Back (P)** move to the next and previous step. A step whose file is outside the Review pane's current scope is shown disabled ("not in this view") and skipped in both directions; Start is disabled when no step is in scope. A step scrolls to its file (expanding it); when the file has open findings the first finding is revealed at its line and focused, as in the findings walk-through. N and P are ignored with a modifier key, after preventDefault and while typing, are pane scoped and are listed in Help > Keyboard Shortcuts, "Review pane". The step resets when a new review finishes.
- **Layout.** The review cards (review bar, rail, findings, simplify, plan-step reviews) scroll inside a region capped at 40% of the pane height, so they can never squeeze the file list to nothing.

Executed (row 2029, 2026-10-26, branch `work/trG`; exact commands and counts in `docs/parity-workstreams/receipts/thinkrail-20261026/row2029/README.md`):
- `apps/orvlet-cli/packages/core/test/change-review.row2029.test.ts` 4 of 4 and `change-review.test.ts` 6 of 6 (prompt asks for the reading order; lenient parse, cap).
- `packages/ui/test/reviewGuideRail.row2029.test.ts` 6 of 6; `reviewGuideRail.pane.row2029.test.tsx` 2 of 2 (real GitPane); `planStepGuideRail.row2029.test.ts` (plan-step entry).
- Real Electron run: `lane.sh app tr2029 -- env ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT=1 node --import tsx tests/fixtures/review-guide-rail-real-app.row2029.mjs` PASSED.

Not run: a real (non-scripted) model's reading order; a plan-step reading order inside Electron; remote (SSH/Tunnel) workspaces.

## File viewer

- **Go to line.** ⌘L on macOS (Xcode/HIG convention) and Ctrl+G elsewhere, active only while the file viewer has focus, and from the viewer's More menu. It opens a small field that accepts `line` or `line:column`; the viewer scrolls to and highlights that line. The binding is declared in the viewer-scoped registry extension `packages/ui/src/lib/codeViewerShortcuts.ts` and is checked against the global shortcut table so it never shadows a global command.
- **Blame.** "Show blame" in the More menu (local and remote workspaces, files inside a Git repository). The Host runs `git blame --porcelain -L <start>,<end> -- <path>` for the visible range only (at most 400 lines per request) and returns `{ lines: [{ line, commit, author, authorTime, summary, isUncommitted }] }`. The viewer requests again when the user scrolls beyond the loaded range. Each line number shows an abbreviated commit and author; hovering a line shows the full summary in the viewer's status row. Uncommitted lines show "Not committed". Failures are shown in the status row and never retried automatically.

## Diff presentation, line menu and drag-out

The Review pane toolbar has **Unified / Side by side** and **Hide whitespace changes**, remembered per viewer; diff lines have a context menu (Copy, Copy Path, Open in Editor, Comment… which steers the open task with an anchored code comment); and a changed file can be dragged out of the app. See `specs/native-desktop-edges.md`, section 8.

## Image diff

A changed image (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, and `.svg` shown as an image) is shown as
pictures instead of "Binary diff is not previewable" or SVG source text.

- The Host reads both versions as bytes through `IGitService.getImageDiff({ workspacePath, path,
  sourceId })`: unstaged compares the index (`:<path>`, or `HEAD:<path>` when not in the index)
  with the working file; staged compares `HEAD:<path>` with `:<path>`; the branch source compares
  the merge base of the upstream and `HEAD` with `HEAD:<path>`. Git runs as `git cat-file blob
  <rev>:<path>` (argument array, 10 s timeout). An added file has no "before" and a deleted file no
  "after". A renamed file is compared under its new path only.
- Each side is returned as `{ mimeType, base64, byteLength }` when it is at most 10 MiB, otherwise
  `{ tooLarge: true, byteLength }`. The type comes from the file's leading bytes (PNG, JPEG, GIF,
  WebP signatures; SVG when the extension is `.svg` and the text contains `<svg`), never from the
  extension alone; bytes that do not match an image type are shown as "Not an image".
- The Review pane renders the images from `data:` URLs in `<img>` elements (the renderer policy
  already allows `data:` images; an SVG in an `<img>` runs no script and loads nothing). Three
  modes, remembered per viewer in browser storage (`orvlet-review-image-diff-mode`):
  - **Side by side** (default): before and after next to each other with their pixel size and file
    size;
  - **Swipe**: both images stacked; a vertical handle (drag, or ←/→ by 5 %) reveals the after
    image left of the handle;
  - **Onion skin**: the after image over the before image with an opacity slider (0–100 %,
    default 50 %).
  - **Difference** (row 2092): the after image blended over the before image with CSS
    `mix-blend-mode: difference` on a black backing, so unchanged pixels are black and changes show
    as the absolute per-channel difference.
  Swipe, onion skin and difference need both versions; with only one side the view shows that side and says
  "Added" or "Deleted".
- Images are checkerboard-backed so transparency is visible, and scaled down to fit the pane
  (never up).
- Remote workspaces use the remote Host's `getImageDiff`, like every other diff.
- The text diff of an SVG is still available below the image view ("Show source diff").

Verification: `packages/services/test/gitImageDiff.test.ts` (real temporary repositories: added,
modified, deleted, staged and unstaged PNG and SVG; size cap; signature detection) and
`packages/ui/test/imageDiff.test.ts` (rendering of the three modes, single-side states, mode
storage and the swipe/opacity math).

## Branch diff from the fork point (row 2058)

The branch scope is `git diff <upstream>...HEAD` (`getBranchComparison`), the changes since the merge
base, so commits fetched onto the base branch after the workspace diverged add no files.
`packages/services/test/gitBranchForkPoint.test.ts` checks this on a real repository (a base that gained
two files and a changed file after the fork lists only the workspace's own file). The comparison base chosen with **Compare with** is remembered per workspace (`GitPane/branchBaseStore.ts`, browser storage keyed by `workspaceIdentity?.trim() || workspacePath`) and never changes how the workspace was created; a base that vanishes is forgotten (row 2106).

## Stacked and One file review (row 2063)

The Review pane has a **Stacked / One file** switch (remembered per viewer under
`orvlet-review-mode`; shown when there are two or more files). Stacked is the existing scrolling list
of file cards. **One file** lists only the file being read, opened and loaded, with **Prev / Next**
(`1 of N`) and the keys **n / N** and **Alt+Down / Alt+Up** (not while typing in a field or with Ctrl or
Cmd). Switching never touches viewed marks or which files are expanded, and returning to Stacked
scrolls to the file that was being read. Rules: `GitPane/reviewModes.ts`; state:
`GitPane/useReviewModeState.ts`; bar: `GitPane/GitPaneReviewModeBar.tsx`. File headers are sticky in Stacked, and the **Jump to file** list highlights the file being read (in Stacked the first file in view, in One file the current one; `data-reading`).

## Large-diff guards (row 2064)

A file with more than 400 changed lines, or a lock or generated path, shows a notice with **Expand**
and **Open as tab** instead of its diff when opened; above 2,000 changed lines the notice says the
diff is too expensive to show automatically and offers **Show anyway**. More than 50 files in Stacked
shows a dismissable hint offering **One file view**; the mode never changes by itself. Counts come
from the file's added and removed line counts (`classifyReviewFile`); the guard is per card and per
session (`GitPane/GitPaneDiffGuard.tsx`). **Open as tab** opens the file in a side-pane tab (the same action is on the file header's context menu).

## Scope failures (row 2106)

When a chosen commit or comparison base no longer exists (the Host's `"<rev>" is not a branch or commit in
this repository.` after a rebase or reset), the pane resets to the branch scope, clears the chosen
commit and base, and shows a toast. Any other failure (a timeout, a network error) keeps the chosen scope
and its last good list and shows "Could not refresh this scope. Showing the last good list." once per
failing streak; a later success clears the streak. Rules: `isVanishedScopeError` in
`GitPane/reviewScopes.ts`; state: `useRevisionScope`. The last-turn scope is unchanged. Test:
`packages/ui/test/reviewScopeFailure.test.ts` (classification) and `packages/ui/test/reviewScopeHook.row2106.test.tsx` (the hook: a timeout keeps the list with one notice per streak, success clears it, a vanished commit is reported).

## Cross-side comment selection (row 2107)

In a unified diff, a line-number selection that starts on a deleted line and ends on an added line (or the
reverse) cannot take a comment: **Comment…** opens no box and a notice under the toolbar says "A comment
anchors to one side of the diff. Select lines on the old side or on the new side, not across both."
with **Dismiss**; the selection itself is left alone. The diff viewer reports the side the selection ended
on (`endSide`), and `isCrossSideSelection` in `lib/diffLineText.ts` decides. Test:
`packages/ui/test/diffCrossSide.test.ts` (the decision only).

## Review changes and editing

- **Review changes** (Review pane toolbar and command palette) runs a read-only reviewer over the pane's source and shows its findings as comment cards on the diff lines, with Fix and Dismiss: `specs/change-review.md`.
- The diff line menu's **Comment…** can also **Save for later**: the comment is kept with the task
  and sent with other review comments (`specs/review-feedback.md`).
- A text file opened from the file tree opens in an editor in its tab (Save, Find in file, Reload, conflict prompt); other file tabs have **Edit**: `specs/file-editor.md`.

## Copy actions and tabs

- File context menus in the Review pane and the file viewer's More menu offer **Copy absolute path**, **Copy path relative to repository** and **Copy path relative to project** (the workspace root), and in the Review pane **Copy git apply command**: `git apply <<'ORVLET_PATCH'` followed by the file's patch and the delimiter (a longer delimiter is chosen if the patch contains the default one). It is copied only; nothing runs.
- The side-pane tab context menu has **Close tabs to the right**, which closes the tabs after the chosen one in the current order.

## Failure semantics and privacy

Git's stderr is shown as detail on failure. Paths and hunk coordinates may be logged; file contents, patches and blame summaries are not. Nothing contacts the network.

## Verification

Executed (row 2027, 2026-10-26, branch `work/tr-2027`):

- `pnpm exec tsx --tsconfig apps/orvlet-cli/packages/bootstrap/tsconfig.json --test apps/orvlet-cli/packages/bootstrap/test/turn-shell-receipts-row2027.test.ts` passes 7 of 7: the port on a real temporary repository (`printf`-style rewrite, new generated file, deletion, ignored file; counts +2/-1, +3/-0, +0/-2; HEAD, `.git/index` bytes, refs and reflog unchanged), a non-Git folder, the real `AgentRuntime` turn path with a scripted model that calls Write and Bash (`printf`, `sed -i`, generator, `rm`; five files listed once, shell origin and counts, HEAD/index/reflog unchanged), the Last turn query with hunks, a runtime without the port, and cold hydration.
- `.../bootstrap/test/v4-turn-data-queries.test.ts` passes 4 of 4, including a protocol-agent turn in a Git project whose only edit is a Bash command (turn header `shell: "tracked"`, query item `origin: "shell"` with hunks) and the non-Git expectation `shell: "unavailable"`.
- `packages/ui/test/turnShellReceipts.row2027.test.tsx` passes 3 of 3 (Changes card Shell label, "Shell edits not tracked", Last turn scope label and counts); `reviewPaneScopes.row1744.test.tsx` still passes 3 of 3.
- Also passing: `workspace-snapshot.test.ts`, `interrupted-files.test.ts`, `v4-edit-earlier-prompt-files.test.ts` (43 of 43 across the five bootstrap files).
- `pnpm typecheck`, `pnpm lint` (0 warnings, 0 errors), `pnpm architecture:check` (0 violations), `pnpm check:english` all exit 0; `node scripts/check-workspace-freshness.mjs` reports the branch fresh.

Not run: a packaged Electron app turn with a real model; a remote (SSH/Tunnel) workspace turn; a very large repository timing measurement; concurrent tasks in one worktree (documented limit).

`packages/ui/test/reviewPaneScopes.row1744.test.tsx`: One commit and Compare with on a real
repository (the newest commit by default, a chosen commit, `release...HEAD` without uncommitted
files) and Last turn from a conversation projection and its `fileChanges` reply (the control-only
turn skipped, patches rebuilt from the hunks).

`packages/services/test/gitHunks.test.ts` covers patch construction (added, removed and mixed lines, partial line selection in both directions, no newline at end of file, new and deleted files, renames), stage/unstage/revert and undo against real temporary repositories, stale-fingerprint refusal, and `git blame --porcelain` parsing. `packages/ui/test/reviewPane.test.ts` covers viewed-state fingerprints and reset on change, the generated-file filter, the git apply command, path variants and the go-to-line parser and shortcut conflict check.

`packages/ui/test/reviewModes.test.ts` (5 tests): guard thresholds, many-files hint, stepping, shortcuts, stored mode.

## Executed in the real app (second pass)

`tests/fixtures/review-pane-real-app.row2063.mjs` (source Electron, disposable profile, scripted loopback model,
60 changed files): the many-files hint, collapsed and too-expensive guards with Expand / Show anyway / Open as
tab, rendered Markdown diff with fold, inserted/deleted blocks and word marks, image Difference mode,
One file mode with n / Shift+N / Alt+Down / Alt+Up, the reading highlight, sticky headers, the cross-side
selection notice, the Branch scope with a remembered base and a vanished base resetting with a toast.
Receipt: `docs/parity-workstreams/receipts/thinkrail-20261026/electron-review-pane/`.

## Keep both in the Review pane (row 2425, wired)

Each unstaged hunk that removes at least one line shows **Keep both** (`data-testid="git-hunk-keep-both"`, `KeepBothButton.tsx`). It runs the Host's
`applyHunks` action `keepBoth` (`packages/services/src/git/hunkService.ts`, `hunkKeepBoth.ts`): the working file keeps the proposed (added) lines and gets the
original (removed) lines back above them, per run of changes (context unchanged). It is built as a patch against the working file, checked with `git apply --check`
first, so a file that no longer matches the hunk is reported ("stale"/"conflict") and nothing is written. Whole hunks only (a line selection is refused), unstaged
only (staged is refused), and a hunk that removes nothing is refused ("no original text to keep"). The toast reads "Kept both versions: put back N lines of the original in <file>".
Tests: `packages/services/test/gitKeepBoth.row2425.test.ts` (real git repository: one and two changes, pure addition refused, staged refused, stale reported);
real app: `tests/fixtures/review-keep-both-real-app.row2425.mjs`. The UI-side `keepBothLines` helper described above is superseded by the Host action.

## Keep both (row 2425)

A compare view's Keep both action places the original and the proposed text of the selected change into the
result (`keepBothLines` in `packages/ui/src/GitPane/hunkKeepBoth.ts`): for each run of changes the removed lines
come first, then the added lines; context lines are unchanged. Status: pure merge logic and tests only; the
Review pane has no per-hunk result-editing control yet, so the button is not wired (PARTIAL).

## Commit picker, host links and totals (row 3210)

- `packages/services/test/reviewCommits.row3210.test.ts` (real temporary repositories): the
  picker range is `merge-base(base, HEAD)..HEAD`; 105 commits return the newest 100 with `truncated`;
  a merge commit lists only its first-parent change; `resolveReviewCommit` finds a commit on another
  branch and its first parent; `diff.relative`, sparse cone and submodule pointer changes read the
  committed records; a nested repository and 5,005 untracked files do not overflow the request.
- `packages/ui/test/reviewCommits.row3210.test.tsx` (the hook sends the base and keeps the limit),
  `packages/ui/test/reviewCommitLinks.row3210.test.ts` (supported hosts, diff/pull-request/external
  decisions, handler fallback), `packages/ui/test/reviewTotals.row3210.test.tsx` (totals name the
  comparison base) and `packages/ui/test/reviewPaneScopes.row1744.test.tsx` (the branch dataset
  carries the resolved base).

Real Electron and remote (SSH/Tunnel) workspace qualification remain parent-owned.
Forge accounts and model credentials are not prerequisites for local URL and Git qualification.

### Commit-link lifecycle and bounded Host reads

The App owns a disposable active-workspace link epoch; the Git pane owns selection. A candidate
URL is parsed before any Host read. Only unknown self-hosted candidate URLs need remote-origin
discovery. Admission requires RPC readiness, matching workspace identity and remote session;
every awaited continuation must still belong to that epoch and latest admitted commit click.
Workspace/session/readiness changes and unmount invalidate pending work, including browser
fallbacks. A pane acknowledges a command by request ID after selection; App consumes only that
ID, so remount cannot replay an old selection. Modifier clicks and explicit context actions
retain the existing in-app/external preference. Read-only leases admit remote-origin discovery.

When the comparison range is empty on main or detached HEAD, One commit retains bounded HEAD
history with an explicit history-fallback label. An unborn repository stays honestly empty.
Metadata output is bounded; complete records survive a byte-cap termination even with a nonzero
exit, while an incomplete first record is an explicit limit error. Commit headers and first-parent
resolution do not depend on reading an unbounded commit message. Root comparisons use the
repository object format's empty tree (SHA-1 or SHA-256), without writing objects.
