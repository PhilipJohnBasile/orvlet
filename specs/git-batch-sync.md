# Selected-repository batch fetch and pull

## Product and ownership

The Git pane exposes **Batch fetch / pull**. The dialog lists this window's open project/workspace
repositories (up to 32 live candidates, including the current project’s additional folders), preserves each target's workspace identity and remote session, and lets the user
select repositories. Opening the dialog performs only local Git inspection on each owning Host.
No repository is selected implicitly. Each row shows its selected remote, current branch/upstream,
readiness and its own last operation result. The user explicitly starts **Fetch selected** or
**Pull selected (fast-forward only)** after reviewing the selected rows. Results remain visible
when another repository fails and when the dialog is closed and reopened during the pane's lifetime.

The UI hook owns only the selection, immutable batch snapshot, pending state and result projection.
Each repository's existing Git service and command provider on its owning Host own all Git I/O,
repository identity, state checks and repository-program approval. There is no cross-Host batch RPC.
The hook sends one request per selected repository, sequentially, retaining each completion or
failure independently. A failed/disconnected/refused repository does not abort unrelated rows.

Targets use `workspaceIdentity?.trim() || workspacePath` and retain `remoteSessionId`; paths alone
never identify a remote workspace. Remote services must match the selected identity/session and
remain the same accessor while a request is dispatched. Missing or changed remote sessions fail
that row; they never fall back to the local Host. A local target requires registered base services.
Results remain associated with the captured target even when selection or connections change.
A preview is bound to the exact service accessor that inspected it, in addition to the target and
Host-side repository fingerprint. Completed receipts and operation failures remain visible when a
workspace closes or previews refresh; inspection failures do not overwrite operation outcomes.

## Host admission and commands

A read-only inspection returns bounded remote names and a plan containing the canonical Git
repository identity, branch, upstream branch, selected remote name and SHA-256 state fingerprint.
The fingerprint includes current HEAD, branch/upstream, selected remote URLs, all configured fetch
refspecs, pruning settings and porcelain working state. Fetch and pull refuse any positive refspec
whose destination is outside `refs/remotes/<selected-remote>/`, any missing mapping, or tag-pruning
configuration. Existing symbolic remote-tracking references pointing outside that same namespace
are refused too; negative branch exclusions remain allowed. Configured force updates within that
remote-tracking namespace are preserved. The feature does not change pruning or force settings; credentials/URLs are not exposed in the result. Runtime schemas validate all requests/results.
Immediately before execution, the Host recomputes the plan and refuses changed identity or state.
It serializes this feature's mutations of the same canonical Git repository.

Fetch uses one explicit `git fetch --no-tags --no-recurse-submodules -- <remote>` command.
Pull uses one explicit `git pull --ff-only --no-rebase --no-autostash --no-tags
--no-recurse-submodules -- <remote> <upstream-branch>` command. Pull requires a named branch,
a configured branch upstream on that selected remote, a clean index/worktree (including untracked
files), and no merge/rebase/cherry-pick/revert in progress. Divergence is refused by Git's fast-forward
check; this feature never creates a merge commit, rebases, stashes, resets, cleans, forces or pushes.
A fetch may update remote-tracking refs even if a later pull step fails; results state this possibility.

Every network mutation uses the existing hardened Git `user-action` trust policy. A repository-trust
prompt occurs before command execution on that same Host; only explicit approval permits the existing
gate's single retry of the rejected admission. No failed Git process, timeout or partially completed
operation is retried automatically. Commands have a bounded timeout/output cap and interactive
credential prompting is disabled by the existing provider. Offline mode refuses fetch/pull.

The host returns a bounded result with action, repository identity, old/new HEAD when readable,
status and an English diagnostic. Failure diagnostics do not echo remote URLs or credentials.
The UI prevents overlapping batches and guards each row against a running workspace task.
User/agent terminal commands outside this service remain independently concurrent; stale-state
checks do not claim a filesystem lock against arbitrary external Git processes.

## Qualification

Use disposable repositories and local bare remotes, never mutation of the contributor checkout:
independent success/failure, fetched refs without changing checkout, fast-forward pull, dirty and
diverged refusal, changed HEAD/remote/repository refusal, and timeout/failure without retries.
Qualify renderer selection/result retention and exact remote identity/session routing, including two
Hosts with the same path and disconnection without local fallback. Keep these checks separate from
packaged Electron and real SSH/network acceptance.


### Executed qualification (2026-09-30)

- `packages/services/test/gitBatch.test.ts`: seven tests with disposable local Git repositories and
  bare file remotes. The public `createGitService` path fetches remote refs without moving HEAD,
  fast-forwards a clean branch, and preserves an unrelated repository failure. Additional cases
  cover changed HEAD/remote/dirty state, replaced Git directory identity, diverged branches,
  exact workspace trust identity and rejected trust without retry. Unsafe/stale fetch refspecs,
  tag pruning and symbolic remote references escaping the selected namespace are refused. Timeout/overlap uses an injected
  admitted command result against real repository preflight; it does not claim a real network timeout.
- `packages/ui/test/gitBatch.test.ts`: exact same-path/different-Host routing, no local fallback,
  changed owner/plan refusal, running-task refusal, independent results and no automatic retry.
- `packages/ui/test/gitBatchRendered.test.tsx`: actual React dialog/hook with service fixtures;
  opening only inspects, no default selection, confirmation cancellation causes no mutation, and
  mixed results survive closing/reopening. This is not packaged Electron or real SSH acceptance.
- Final full workspace `pnpm typecheck` passed after the concurrent plugin contracts were repaired.
  `pnpm lint` passed with 93 warnings outside this slice; scoped lint had no warnings or errors.
  Full and changed `pnpm architecture:check` both reported zero violations.

No contributor repository mutation, external remote access or credential use was needed. Real SSH
transport failures and packaged application interaction remain separate release acceptance checks.
