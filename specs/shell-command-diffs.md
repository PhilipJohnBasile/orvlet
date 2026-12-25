# File observations around a shell command

## Scope and ownership

Bash accepts optional `diff_paths`: one to eight explicit paths to existing text files under the
current workspace root. This path is opt-in and Read-approved; the automatic Git-workspace discovery and its bounded
content diffs are described below. The tool result shows a bounded diff
of the successfully observed before/after text for this invocation.

These are **changes observed during a command**, not proof of exclusive shell authorship. An editor,
watcher or another process may have written the same file. Through `diff_paths`, unselected files
are not read or reported. Background executions, failed/interrupted/retried commands and binary or
large files have no diff on either path.

The task's existing tool executor remains the permission and Read-state owner. Bash uses its nested
Read capability, retaining offered-tool selection, hooks, Read permissions, secret-file checks and
approval. Bash’s nested capability exposes only already-offered Read; it cannot call other tools.
RunCode retains Bash availability while general recursive callers and interactive questions remain
excluded. A missing or denied Read never authorizes a direct filesystem fallback. Before each capture it invalidates only the selected path's derived Read cache, so an old
cached response cannot become a new before-state. No snapshot bypasses Read approval. Missing or
denied Read capability produces an unavailable observation while preserving ordinary shell behavior.

## Capture and execution order

1. After Bash admission, resolve explicit paths against the original working directory. Reject
   paths outside the canonical workspace root, symlinks, multiple hard links, private/secret paths,
   nonregular files, and files larger than 32 KiB. Refusal does not read their contents.
2. Request a fresh ordinary nested Read for each eligible path, then accept only a new complete
   UTF-8/LF Read-state entry matching the exact path, file identity and bounded size. Partial,
   rewritten, unavailable or stale reads do not produce a baseline.
3. Execute the original command through its existing execution port, sandbox and approval logic.
   Supplying `diff_paths` keeps execution in the foreground; explicit background requests return
   unavailable observations. The command timeout and cancellation behavior remain in force.
4. Immediately after the foreground process ends, repeat approved fresh reads of eligible paths.
   A changed canonical root, symlink, hard link or file identity makes the observation unavailable.
   Cancelled commands and sandbox retries have no combined diff; they report unavailable instead.
5. Diff only the accepted paired snapshots. Bound each patch and its display. Include the exact
   tool call ID, observation start/end times, unavailable reasons and truncation state. No claim
   of zero changes is made for a refused or incomplete observation.

File observations are attached to the existing `bash_output` display, persisted with the normal
tool result and projected through the current Host/session route. The renderer does not read files;
it validates and displays the observation contract under the Bash result. Model text includes the
same attribution boundary and a bounded summary. No automatic retry, rollback or file writes occur.

The existing Read adapter and permission path remain the authority for reads. Pre/post file identity
checks detect ordinary replacements but do not provide an operating-system transaction against
malicious concurrent filesystem manipulation; observation is not exclusive causal attribution.

## Automatic changed-file discovery (Git workspaces)

Every foreground Bash call whose workspace root is inside a Git work tree also records **which**
files changed during the command; the names come from metadata only (the content diffs of the next
section are a separate, bounded step):

- Before and after the command, `git status --porcelain=v1 -z --untracked-files=all --no-renames
  --ignore-submodules=all` runs through the existing read-only Git route (`runReadOnlyGit`: hardened
  at `read`, argv only, read-only sandbox without network when the sandbox is enforced). Each listed
  path also gets a metadata `stat` (size, modification time, file identity) through the file-system
  port. Listing reads no file bytes; this adds no Read and needs no Read approval.
- A path is reported when it appears, disappears or changes its status code between the two
  snapshots, or when a path dirty in both snapshots changed size, modification time or identity:
  `added` (new untracked or added path), `deleted` (gone or deleted in the index/work tree),
  `modified`, `replaced` (a path dirty before the command now has a new file identity, as an atomic
  rename-over does; a clean file replaced this way shows as `modified`) or
  `reverted` (dirty before, clean after). Files changed and changed back during the command, files
  ignored by `.gitignore`, and changes inside submodules are not visible to this check.
- Bounds: more than 2,000 entries in either snapshot, a Git failure or timeout, a non-Git workspace
  root, a background or cancelled command, or an overlapping shell invocation in the same workspace
  make discovery `unavailable` with a reason; nothing is guessed. At most 200 changed paths are
  listed (`truncated` marks the rest).
- The result is `fileObservations.discovered` (`{ status, reason?, files[{ path, change }],
  truncated? }`, paths relative to the Git root), shown under the Bash result with the same
  "observed during this command, not exclusive authorship" wording. Each added, modified or replaced
  path has **Open**. When the entry carries an automatic content diff (next section), **Open** shows
  that diff in the side pane's diff view (`patch` code-viewer source); otherwise it opens the file in
  the preview pane through the Host's normal workspace file read (its own secret-file and
  containment checks apply). The model receives the bounded list of names only, never diff text.
- `diff_paths` (above) stays available for files outside a Git work tree and for explicit,
  Read-approved observations.
- **Cost.** Discovery adds two hardened `git status` runs (each with the read-only Git timeout of
  20 s) and one metadata `stat` per listed path to every foreground command in a Git work tree.
  A non-Git root costs one `git rev-parse` and then nothing. In large repositories this is the
  price of the feature; above 2,000 entries it reports `unavailable` instead of stat-ing more.
- The task Walkthrough counts added, modified and replaced paths from discovery as changed files
  (line counts unknown, shown as +0 −0), so it never says "No file changes" while a command card
  lists changes.

## Automatic content diffs (Git workspaces)

Discovery also attaches a bounded unified diff to each listed path whose before and after contents
are small text, so the tool result and the diff pane show **what** changed, not only which file:

- **Before contents.** For a path clean before the command, the before content is its blob in the
  commit `HEAD` named before the command (`git rev-parse --verify HEAD` in the before snapshot,
  then `git cat-file blob <commit>:<path>` through the same read-only Git route; content filters
  such as line-ending conversion are not applied). A path absent before (new file) has empty before
  content. A path already dirty before the command is read from disk during the before snapshot.
- **After contents.** Read from disk after the command; a deleted path has empty after content.
- **Eligibility of each read.** Only a regular file (no symbolic link, no directory) whose real path
  stays inside the Git root, at most 32 KiB, and that is not a secret file (`isSecretFilePath`) or
  Orvlet private state. The project's Read deny rules apply: when `isPeerToolDenied("Read",
  { file_path })` refuses the path (or the check is unavailable), no content is read. Content with a
  NUL byte or invalid UTF-8 is binary: no diff. The before-snapshot reads of dirty paths stop after
  64 files or 1 MiB in total; later dirty paths get no diff.
- **Bounds of the result.** At most 20 paths per command carry a diff; each patch is cut at 8,192
  characters (`truncated`), and diffs stop once their total reaches 64 KiB. A path without a diff
  carries `diffUnavailable` with the reason (too large, binary, secret, denied, symbolic link, over
  the per-command limit, unreadable). Changed-and-restored content yields no entry, as before.
- **What reads these bytes.** The tool handler on the task's own Host, through the file-system port
  and the read-only Git route. Nothing is written. The diff text lives only in the tool result's
  `display` (shown to the user, persisted with the tool result and routed like any other display);
  it is not added to the model-visible text. This is the same observation boundary as discovery:
  changes seen during the command, not exclusive authorship.
- **Cost.** At most one `git rev-parse` more per command, one bounded disk read per dirty path
  (capped as above) before the command, and per listed path at most one `git cat-file` and one disk
  read after it.

## Qualification

Use disposable directories and real shell execution, never the contributor checkout: exact dirty
before-state, selected-only reads, separate Read denial, outside/private/symlink/hardlink refusal,
changed identity, binary/size/partial refusal, command failure, background/cancellation/retry limits,
structured display round trip and a rendered observation panel. Keep source/model fixtures distinct
from packaged Electron acceptance and arbitrary concurrent-process guarantees.


## Executed qualification (2026-09-30)

- Seven core regression tests use real `/bin/sh` execution and the Node filesystem/Read handler in
  disposable directories. They prove the dirty working-file baseline, repeat-call fresh reads,
  selected-only capture, absent/denied Read, private/outside/symlink/hardlink/size/binary/partial
  refusal, replacement/deletion refusal, failed command and overlapping invocation handling.
- The nested-port test verifies only already-offered Read is exposed and executor denial propagates;
  RunCode still accepts Bash. The existing fourteen Bash sandbox tests pass unchanged, and the
  existing eighteen RunCode tests pass with their real isolated program processes. The latter
  required execution outside the outer test sandbox so their own sandbox could start.
- Two rendered React/contract tests verify expandable patch text, unavailable/truncated states,
  explicit interval-attribution disclosure and schema limits. The display is serialized through
  both the CLI contract and shared renderer schema in the core integration fixture.
- Full workspace `pnpm typecheck`, CLI core `typecheck`, contracts build and full/changed architecture
  checks pass. Scoped shared/UI lint is clean. CLI scoped lint reports the already-oversized
  `types.ts` and `bash.ts`; the capability union changes no line count in `types.ts`, and `bash.ts`
  was above the limit before this integration. The final full workspace lint passes after the
  concurrent training supervisor change was repaired (94 warnings outside this slice, zero errors).

This is **Partial** against automatic per-command capture. It does not cover all workspace files,
new/deleted or atomically replaced files, failed/background/retried commands, binary/large files,
exclusive attribution against independent editors/processes, or packaged Electron acceptance.
Detached descendants may keep writing after their parent shell exits; this observation is bounded
by the foreground invocation and does not claim their later effects. Existing Read adapter/path
checks are reused; this work does not add a transactional filesystem or new security boundary.
