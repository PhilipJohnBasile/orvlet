# Target-branch conflict preview

## User flow and scope

Git Graph → **Conflict preview** compares the current committed HEAD with an
explicitly selected local or remote-tracking branch. Branches and their full
object ids are read from this workspace's Host; no fetch occurs. The user starts
the calculation. The result shows both exact commit ids, the target ref and
whether Git's three-way merge is clean or has actual merge conflicts. Clean
overlapping edits are not called conflicts merely because diff ranges overlap.

The preview is a merge of committed trees only. Staged, unstaged and untracked
changes, future fetched commits and checkout feasibility are excluded and this
is stated next to the controls. It does not merge, rebase, checkout, reset,
stage, commit, create branches, resolve conflicts or offer automatic application.
Dirty checkouts and an existing in-progress operation remain unchanged.

## Owner and protocol

The owning Host's `IGitService` resolves refs and runs Git through its existing
asynchronous command provider. Public request/result schemas validate the
repository directory identity, full SHA-1/SHA-256 ids, exact refs, limits and
result structure. Only `refs/heads/*` and `refs/remotes/*` are selectable;
symbolic remote HEAD aliases are omitted. The target list is bounded, with a
visible notice when it omits entries. No target is fetched or invented.

The renderer hook keeps transient target selection and last result only. The
service instance plus workspace path scopes each request; existing workspace
service routing keeps identical paths on different Hosts distinct. Refresh,
changing selection/Host/workspace and unmount invalidate late results. Repeated
clicks are gated while a preview is running; there is no background queue or
persistent preview cache. Main gains no workspace state.

The Host checks repository directory identity, HEAD identity and the selected
target id before calculation and again afterward. A changed ref, repository or
supported merge policy returns a stale outcome and asks for refresh. A result
describes its pinned commits at computation time, not a promise about future
external Git changes.

## Isolated real merge calculation

Use `git merge-tree --write-tree --messages --name-only -z` on the full ids.
Each request creates its own disposable bare Git directory. Its object directory,
index and quarantine path are inside that disposable directory. Original
objects are read only through Git's alternates mechanism; all synthesized merge
trees/blobs remain disposable. No refs, reflogs, objects, index or working files
in the user's repository are written. Cleanup removes only the directory that
this request created, after its Git process has stopped.

The isolated Git configuration disables hooks, optional locks, automatic
maintenance, filesystem-monitor helpers, replacement objects, lazy object
fetching, pagers and prompts. Its global/system configuration and template
sources are empty. The local Git runner/identity implementation is shared with
stash operations; stash admission, serialization and recovery semantics remain
unchanged by that extraction.

Repository paths are scalar Git outputs. Read directory values separately and
remove only their protocol terminal LF; preserve Unicode, embedded newlines and
trailing spaces in roots and separate Git directories. Do not split paths into
lines, trim them or decode them as display-quoted metadata.

Preview uses committed HEAD attributes and supported Git merge options. Custom
merge drivers, renormalization, incompatible external attribute overrides and
unavailable objects are explicit unsupported outcomes; they never execute a
helper, fetch content or silently fall back to a line-diff heuristic. Supported
rename and built-in merge-driver behavior is computed by Git itself. Shallow
history, nonempty external attributes/grafts and submodule entries are refused;
the isolated repository has no submodule history with which to qualify a merge.
Binary,
rename and directory/file conflicts are reported as Git conflict records.
Unrelated histories are refused rather than implicitly allowing their merge.

The calculation has a total deadline and per-command timeouts, bounded Git output,
bounded paths/messages and strict parsing of the NUL-delimited machine output.
A timeout, malformed or truncated answer is not presented as a clean merge.
Git must support the required merge-tree and no-lazy-fetch options. Errors and
untrusted Git messages render as bounded plain text without terminal controls;
private filenames and merge output are not logged.

The calculation admits at most 10,000 committed paths for attribute checks and
500 conflict paths/messages. Effective rename options and built-in default
drivers are forwarded into isolated configuration; committed HEAD attributes
are the attribute source. Configuration and external attribute-file identity
are rechecked before publishing. If process termination cannot be confirmed,
the result is an error and that request's temporary storage is retained rather
than removed underneath a possibly live process. Ordinary success, refusal and
confirmed timeout paths remove their disposable storage.

## Acceptance gates

- Real disposable Git repositories: clean disjoint changes, overlapping edits
  that merge cleanly, true content conflicts, binary conflicts, rename and
  directory/file conflict records; local and remote-tracking targets.
- Exact HEAD/target/repository stale detection, unsupported custom drivers and
  attributes, missing objects/unrelated history, malformed/output-limited or
  timed-out replies. No helper markers created and no network command admitted.
- Compare original HEAD, refs, index bytes, staged/unstaged patches, untracked
  data and original object-store inventory before and after; inspect temporary
  object creation and cleanup, including failure paths.
- Renderer races across same-path Hosts, selection changes, duplicate starts,
  refresh/unmount and delayed results.
- Actual source Electron controls through the real Host: choose a target,
  observe real clean and conflicting Git outcomes, preserve a dirty checkout,
  and show a stale or unavailable result. No model inference or synthetic Git
  adapter qualifies this joined gate.

## Qualified evidence (2026-09-27)

- `packages/services/test/gitConflictPreview.test.ts`: **8/8 passed**, using
  real disposable Git repositories and the actual command provider for clean,
  content/binary/rename/directory conflicts, union attributes, missing blobs,
  shallow/submodule/custom-driver refusals, pinned-ref/policy changes and original
  repository/worktree byte preservation. Timeout/output-limit/malformed replies
  are injected after real commands to qualify refusal and cleanup; this is not
  a real hung-Git termination receipt.
- `packages/ui/test/gitConflictPreview.test.ts`: **1/1 passed** for the actual
  hook under React StrictMode with deferred service replies: same-path Hosts,
  changed selection, duplicate calls, mismatched result ids, refresh and unmount.
- `scripts/verify-git-conflict-preview-ui.mjs`: **4/4 passed** in the actual
  source Electron app through the workspace Host and real Git. The controls
  selected clean and remote-tracking conflicting branches, displayed exact
  commits and Git conflict details, rejected an externally moved target as stale,
  and refused a configured external merge helper without executing it. Each
  calculation preserved the original repository/worktree byte inventory despite
  staged, unstaged and untracked changes. No model or synthetic Git adapter was
  used. Receipt: `orvlet-acp-test-Yxa7RP/receipt.json`; screenshots:
  `conflict-preview.png` and `conflict-preview-unsupported.png` in that directory.
- Scoped shared/services/UI TypeScript checks, scoped lint and changed
  architecture checks passed. Related stash/reflog/conflict regressions passed
  after the shared repository identity/path extraction.

The source Electron receipt does not establish a signed release, a live SSH
connection, unsupported Git versions, submodule merge support, custom-helper
execution or checkout feasibility. The explicit unsupported cases and bounds
above remain part of the feature contract.

## Cherry-pick dry run

Git Graph → **Conflict preview** has a second mode, **Cherry-pick**, for one or more selected
commits (up to 20, applied in the order the user lists them; **Preview cherry-pick** on a commit in
the graph fills the list). It answers "would `git cherry-pick <commits>` on the current HEAD stop on
conflicts?" before anything touches the working tree.

- `previewCherryPick({ workspacePath, headCommitId, commits })` uses the same disposable object
  storage, policy checks and stale checks as the branch preview. For each commit in order it runs
  `git merge-tree --write-tree --messages --name-only -z --merge-base=<commit's parent> <current>
  <commit>`; a clean step writes a disposable commit (`git commit-tree`, fixed identity, inside the
  disposable storage) that becomes `<current>` for the next step. The first conflicting step stops the
  run; later commits are reported as not computed. A merge commit or a root commit is refused
  (`unsupported`). The user's repository gains no objects, refs or index changes.
- The result lists every step (`clean`, `conflicts` with the conflicting paths and Git's messages, or
  `not-computed`) and an overall `clean`, `conflicts`, `stale` or `unsupported`.
- **Cherry-pick** is enabled after a clean preview. `cherryPickCommits({ workspacePath,
  expectedHead, commits, confirmed: true })` requires a clean working tree and index, the same HEAD as
  the preview, and no operation in progress; creates `refs/orvlet/backups/cherry-pick-<UTC time>`;
  and runs `git cherry-pick -x <commits>` with hooks disabled and `GIT_EDITOR=true`. If Git stops on a
  conflict anyway (the working tree differed from the preview's assumptions), the result says so and
  the operation controls (below) and the Git pane's conflict view take over.
- **Operation controls.** `controlGitOperation({ workspacePath, operation, action, confirmed: true })`
  runs `git <rebase|cherry-pick> --continue | --skip | --abort` for the operation in progress
  (`GIT_EDITOR=true`, hooks disabled). The operation must match the one Git reports; continue is
  refused while conflicted paths remain.

Verification: `packages/services/test/gitCherryPickPreview.test.ts` (real repositories: a clean
two-commit preview, a conflict at the second step with its path, stale HEAD, merge commit refused,
no new objects in the user's object store, cherry-pick after a clean preview, and continue/abort of a
conflicting cherry-pick).

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. The private merge storage runs at `internal-write`; repository reads at `read`.
