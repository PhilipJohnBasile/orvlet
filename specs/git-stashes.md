# Named stash browser

## Scope and ownership

Git Graph → **Stashes** lists the repository's named stashes, newest first. A
selected full object id has separate staged, unstaged and untracked patch
previews. Create stash requires a name and explicit confirmation that Git will
remove the captured changes from the checkout. Including nonignored untracked
files is opt-in; ignored files are never included. The scope is the whole Git
checkout, even when the workspace is a subdirectory.

The workspace Host's `IGitService` owns all reads and mutations through the
existing asynchronous Git command provider. Git refs, objects, index and working
files are the only accepted state. The UI hook keeps transient projections and
drafts, scoped by the service instance plus workspace path; the existing scoped
service provider routes remote Hosts. Identical paths on different Hosts never
share a projection. Main gains no repository state or task ownership.

## Admission and effects

Runtime-validated requests carry the read's repository root, Git-directory
identity and stash-list fingerprint. The Host re-resolves those values, refuses
directory replacement and stale lists, and serializes its stash mutations by
canonical common Git directory. There is no retry of an ambiguous mutation.
Stash lists are bounded to 200 entries; a larger list is visibly truncated and
mutations are refused until the user manages it with Git. Commands have bounded
output and deadlines. The renderer cannot supply an arbitrary execution path,
ref, revision expression or command option.

**Apply** uses the selected immutable stash object id. **Restore staged state**
defaults on and passes Git's `--index`; disabling it explicitly requests ordinary
apply semantics. Apply/pop require a clean tracked and nonignored-untracked
checkout and refuse preexisting conflicts or merge/rebase/cherry-pick/revert
operations. This conservative refusal protects existing changes; users can
create a stash first. Git can still conflict when the checked-out commit has
diverged from the stash base. Failed or conflicted apply leaves the stash in
the list, reports that Git may have changed files, and never retries without
`--index`. Pop removes the entry only after successful apply and a fresh list
check; if that check fails, the applied changes and original stash remain.

Conflict results expose up to 200 current conflicted paths with an explicit
truncation notice for larger sets, and reuse
`GitPaneConflictView` and the existing Host conflict APIs: accept current,
incoming or both, manual editing and confirmed staging. No automatic reset,
commit, continuation, abort, file deletion or second conflict engine is added.

## Drop and durable recovery

Pop and Drop explicitly confirm removing an entry from the normal stash list.
Before selector deletion, every distinct object in the observed bounded list
is preserved using create-only `refs/orvlet/stash-recovery/<full-object-id>` refs.
An existing recovery ref must point to that exact object; a collision or failed
save refuses deletion. The full list is re-read immediately before deletion.
Known changes invalidate the operation. The selected id is also preserved
before applying. Recovery refs survive app restart and ordinary Git garbage
collection. **Recovery copies** lists them and **Restore to stash list** uses
`git stash store` with an explicit name. Copies remain after restoration; this
feature does not permanently delete recovery refs or promise an off-disk backup.

Git's public stash-drop operation identifies an entry by reflog index, not an
atomic object-id compare-and-delete. An external Git process can change the
list between the final check and deletion. Orvlet does not claim immunity to
that race. It backs up every observed candidate, verifies the resulting list,
and reports an unexpected result with recovery guidance. Entries newly created
by an external writer after the last observation are outside that recovery
snapshot. Users must avoid concurrent external stash writes. Orvlet never edits
reflog files directly, locks another process out using undocumented files, or
rewrites the entire stash history.

## Boundaries, failures and presentation

Git hooks, replacement objects, pagers, external diff/text conversion and lazy
object fetching are disabled for these operations. Filesystem-monitor helpers,
automatic maintenance and recursive submodule operations are disabled. Create,
Apply and Pop refuse paths with active named Git filter attributes because those
helpers can execute arbitrary code or fetch objects; use Git directly for such
repositories. Current/index attributes and selected stash-tree attributes are
checked with bounded path lists (at most 10,000 paths). Unused global filter configuration is allowed.
Configured helper drivers literally named `set`, `unset` or `unspecified` are
refused because Git's attribute output cannot distinguish those names from its
boolean/missing attribute sentinels.
Git must support the explicit
`--no-lazy-fetch` option; an older binary refuses safely. No network, shell,
credentials, telemetry or background refresh is introduced. Preview output is
bounded to 512 KiB per category and marked when cut; binary patches are shown
as Git's binary-change summary. Metadata is bounded text with control characters
removed; private patch contents and stash names are not logged.

Changing Host/workspace or unmounting invalidates pending presentation, including
previews and mutation acknowledgements. A synchronous submission gate prevents
double clicks. Closing does not cancel or roll back an admitted Git command.
After any attempted mutation, the view re-reads accepted Git state. Errors
distinguish stale state, dirty checkout, conflicts, missing objects, command
limits and uncertain outcomes. No user-settings or database migration is needed.

Confirmations retain the complete repository path, object id and supplied name.
The shared confirmation header can shrink inside its card and wraps long tokens,
so a long path or name never pushes the description or action buttons outside
the visible card. Runtime acceptance checks rendered description/button bounds,
not just the presence of the confirmation text.

## Acceptance gates

- Real temporary repositories: named creation with staged/unstaged/untracked
  distinctions and ignored preservation; three preview categories; apply with
  and without index; successful pop; conflicted pop retaining the entry; drop,
  persisted recovery listing and restore after a fresh service instance.
- Dirty/operation admission, malformed requests, missing objects, repository
  replacement, truncated lists/commands, failed recovery save, queued own writes,
  adversarial selector shifts before final admission and after it. Inspect real
  refs, index, files and stash list, not only success messages.
- Hook scope tests for same path/different Host, selection races, duplicate
  clicks, unmount and delayed acknowledgements.
- Source Electron through the real Host and disposable repository: reachable
  creation/preview/apply/pop/drop/recovery controls, explicit confirmations and
  the existing conflict resolver. No synthetic Git adapter qualifies this gate.

Qualified locally by twelve real Git service tests and seven actual source Electron
acceptance groups, including a full app restart and conflict resolution. See
`docs/parity-v24-verification.md`. These do not qualify a signed release, live remote
connection, arbitrary Git version or concurrent external mutation atomicity.

## Git hardening

Orvlet's own Git here is hardened as described in `specs/git-hardening.md`. The stash list and previews run at `read`; apply, pop, drop, store and create are `user-action`.
