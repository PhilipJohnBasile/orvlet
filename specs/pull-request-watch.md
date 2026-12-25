# Pull request watch

## Goal

A task that has an open pull request can ask Orvlet to keep an eye on it: when CI fails, a reviewer
leaves comments, or the branch gets merge conflicts, the task receives a follow-up turn with the
details so the agent can fix it. Everything is opt-in per pull request, off by default, bounded, and
never happens behind the user's back: the polling interval is a visible setting, every follow-up is
an ordinary turn in the task's transcript, and nothing is merged without a confirmation each time.

## Terms

- **Watch**: the record that links one task to one pull request with the chosen reactions. At most
  one watch per task.
- **Facts**: what the last poll read from GitHub (PR state, draft, head and base commits, review
  decision, mergeability, checks, review comment ids). Facts are held in memory by the owning Host
  and never persisted.
- **Derived status**: a pure function of the facts (`derivePullRequestWatchStatus`,
  `@orvlet/shared/pull-request-watch`). It is recomputed on every read and never stored.
- **Signal**: a condition that a reaction can address: `ci` (failing checks), `review` (review
  comments not yet sent to the task) and `conflict` (the PR cannot merge because of conflicts).
- **Signature**: a string that identifies one occurrence of a signal (below). A signature is sent to
  the task at most once.

## Ownership

- The watch belongs to the **window's Local Host** that runs the task's local workspace
  (`packages/desktop/src/host/pullRequestWatchHost.ts` wires `createPullRequestWatchService` from
  `packages/services/src/pull-request-watch/`). Main owns no watch state. The renderer reads and
  changes watches only through `IPullRequestWatchService` (`ServiceChannels.PullRequestWatch`).
- Records live in `{dataRoot}/pull-request-watch/watches-v1.json` (private file, written atomically
  under the shared file lock). Settings live in the same file.
- Several windows may run several Local Hosts. Each Host polls only watches it holds a **lease** on.
  A lease is `{ hostId, expiresAt }` in the record; a Host takes a watch whose lease is missing or
  expired, and renews its own lease on every poll to `now + 3 × interval`. A Host that exits stops
  renewing; another Host takes over after expiry. The Host that creates or resumes a watch takes the
  lease at once. A stale write is rejected: every record change is a read-modify-write under the file
  lock that checks the lease holder.
- Only local workspaces can be watched. A task in a remote workspace shows the toggle disabled with
  "Watching is available for local projects." Workspace identity is `workspaceIdentity?.trim() ||
  workspacePath`; a watch is matched by that key and the task id, never by path alone.
- GitHub access uses the same Host adapter as `specs/github.md` (`gh` first, then a saved token),
  with the same environment, redaction and error model.

## Creating a watch

The Git pane's pull request section shows, for the task the pane belongs to and an open PR, a
**Watch this PR** switch (off by default). Turning it on opens its options inline:

- **Fix failing CI** (on by default when the watch is turned on)
- **Address review comments** (on)
- **Resolve merge conflicts** (on)
- **Offer to merge when ready** (off; see Auto-merge)

The watch stores `{ watchId, taskId, workspacePath, workspaceIdentity?, workspaceKey, repository
{ host, owner, repo }, number, url, headRefName, reactions, autoMerge { enabled, method }, createdAt,
updatedAt, paused?, signals, reviewCursor, declinedMergeHead? }`. Turning the switch off deletes the
record. Turning it on again starts fresh (new signatures, attempts reset).

## Polling

- One timer per Host, only while that Host leases at least one active (not paused) watch. The
  interval is **Settings → Automations → Check GitHub every** (`pollIntervalSeconds`, default 60,
  allowed 30–3600). Changing it applies from the next tick.
- A tick polls the Host's watches one after another. For each: PR by number
  (`gh pr view <n> --json …headRefOid,baseRefOid,mergeStateStatus…`), checks
  (`gh pr checks <n>`), and review comments (`gh api …/pulls/<n>/comments`). There are no retries.
- Any GitHub error pauses that watch with the error text (`paused: { reason: "error", message }`).
  Rate limits show the reset time. The watch stays paused until the user presses **Resume**; the
  interval never hammers a failing endpoint.
- A PR that is merged or closed ends reactions: the watch is paused with reason `merged` or `closed`
  and its status stays visible until the user removes the watch.
- **Check now** in the Git pane polls that watch immediately.
- **Status-only watches.** With **Auto-archive after PR merge or close** on, a task that created a
  pull request with `gh pr create` gets a watch with every reaction and auto-merge off, so only its
  end is observed (`specs/session-pull-request-links.md`).
- **Archive the task when the PR merges or closes** (opt-in per watch, default from Settings, off):
  the pause marks the watch's `autoArchive` pending and the renderer archives it once with the
  sidebar's guards and Undo (`specs/task-quick-actions.md` §2).

## Event-driven GitHub watch (SSE)

When a leased, active watch targets a `github.com` pull request and the Local Host has a GitHub token
available through the existing Host credential path (`github.authentication.readToken("github.com")`),
the watch service attaches an event-driven Server-Sent Events (SSE) listener
(`packages/services/src/git/githubPullRequestEvents.ts`, bridged through
`packages/services/src/pull-request-watch/pullRequestWatchEventBridge.ts`) to wake the watch
immediately when GitHub reports a change, while keeping scheduled polling as the automatic fallback.

- **Subscribed events.** Subscriptions are requested with `POST https://api.github.com/event-subscriptions`
  for `resource_url = https://github.com/<owner>/<repo>/pull/<number>` and event types:
  - `com.github.pull_request.review.submitted.v1`
  - `com.github.pull_request.head.changed.v1`
  - `com.github.pull_request.state.changed.v1`
  - `com.github.pull_request.merge_conflict.v1`
  - `com.github.pull_request.check_suite.status.changed.v1`
- **Strict origin pinning and redirect refusal.** Only `github.com` pull requests are eligible;
  GitHub Enterprise Server or any other host is refused locally without network traffic and uses
  scheduled polling. Subscription creation, stream opening (`GET <events_url>`), and teardown
  (`DELETE /event-subscriptions/<id>`) are strictly pinned to origin `https://api.github.com` with no
  URL userinfo. Every `events_url` returned by GitHub must parse to origin `https://api.github.com`
  before any request is opened. All requests use `redirect: "manual"` and refuse any `3xx` redirect so
  credentials are never forwarded to unexpected origins or redirect targets.
- **45-second silence watchdog and bounded SSE parser.** GitHub sends keep-alive comments at least
  every 15 seconds while a stream is idle. The stream reader arms a 45-second silence watchdog reset
  on every received byte chunk; silence past 45 seconds aborts the stream through its `AbortController`
  and reconnects with bounded backoff (or stops after max failures). SSE framing enforces bounded
  line and event buffer limits (64 KiB line buffer, 256 KiB event payload) and rejects oversized
  frames without unbounded memory growth.
- **Explicit refusal backoffs and offline behavior.** SSE errors never pause the pull request watch
  and never enter tight retry loops:
  - `401` / `403` (unauthorized or event streams unavailable for the account): records a host-level
    1-hour refusal backoff and falls back to scheduled polling.
  - `404` / `410` (resource unavailable or subscription gone): records a per-PR 1-hour refusal
    backoff and falls back to scheduled polling.
  - `422` (account subscription limit reached): records a host-level 10-minute limit backoff and
    falls back to scheduled polling.
  - `429` (rate-limited): parses `Retry-After` or `X-RateLimit-Reset` (clamped between 60 seconds and
    1 hour, defaulting to 5 minutes), records a host-level backoff, and falls back to scheduled polling.
  - Transient disconnects use bounded jittered exponential backoff (capped at 60 seconds, up to 6
    consecutive unhealthy failures; a stream open for at least 2 minutes or having delivered an event
    resets the failure counter), then stop and rely on scheduled polling.
  - While **Work offline** is enabled (`currentOfflineModeState()?.isOffline()`), no SSE subscription
    or reconnect is started and active streams are aborted immediately (zero hidden network retries
    when offline).
- **Ownership, debounced wakeup, and teardown.** `PullRequestWatchService` remains the sole owner of
  watch state, leases, and evaluation. Incoming SSE events trigger a debounced immediate refresh
  (500 ms coalescing window) queued on the watch service's single serialization queue (`pollOne` with
  lease and pause checks intact). Removing, pausing, ending (merged/closed), losing the lease on a
  watch, going offline, or disposing the service immediately aborts the stream's `AbortController`,
  cancels all watchdog and debounce timers, and issues a bounded best-effort
  `DELETE https://api.github.com/event-subscriptions/<id>` (skipped while offline). Tokens,
  authorization headers, and subscription `events_url` values are never logged; diagnostics go
  through `createServiceLogger("pr-watch-events")`.

## Reactions

A poll first updates facts, then evaluates signals in the order conflict, ci, review. At most one
follow-up is sent per watch per tick.

| Signal | Condition (from facts) | Signature | Cleared when |
| --- | --- | --- | --- |
| `ci` | at least one check `fail` | `ci:<headSha>:<sorted failing check names>` | no check is failing or pending and at least one passed |
| `conflict` | `mergeable = CONFLICTING` | `conflict:<headSha>:<baseSha>` | `mergeable = MERGEABLE` |
| `review` | review comments with an id greater than the review cursor | `review:<highest id in the batch>` | no unsent comments and review decision is not `CHANGES_REQUESTED` |

- **Dedupe.** A signature already sent (stored in `signals[kind].sentSignatures`, last 20) is never
  sent again.
- **Attempts.** Each follow-up increments `signals[kind].attempts`. When the signal clears, attempts
  reset to 0. When a new signature arrives and attempts already equal **Stop after** (`maxAttempts`,
  Settings, default 3, allowed 1–10), nothing is sent: the signal is marked `exhausted`, the watch
  shows "Stopped fixing CI after 3 attempts" (or the matching text), and the renderer shows a task
  notification (subject to the notification preferences) naming the task. An exhausted signal
  sends nothing more until the user presses **Reset attempts** or the signal clears.
- **Busy tasks.** A follow-up is sent only when the task's sessions-index entry (the same fact source
  as the approval indicator and the Agents page) is not running, not prewarming and has no pending
  permission or question. Otherwise the signal stays pending and is evaluated again at the next tick;
  this is not a retry of a request, only the next scheduled evaluation. A Host whose sessions index
  for the workspace has not delivered its first snapshot yet sends nothing.
- **Review batching.** One batch at a time: the batch is every unsent comment (at most 20, oldest
  first); the cursor moves to the highest id sent only after the send is accepted. The next batch is
  sent only on a later tick when the task is idle again.
- **Delivery.** The follow-up goes through the same path as a scheduled automation on a linked task:
  `resumeTask` for the task's workspace, then `sendPrompt` with `clientMode: "desktop-continuous"`
  and a fresh trace id `prwatch:<watchId>:<signature hash>`. The runtime's command admission orders it
  with other input; owner/lease and stale-run defenses are unchanged. A rejected send is recorded as
  the watch's last error and pauses the watch; it is not retried.
- **Content.** Follow-ups are plain English and name what triggered them:
  - CI: the failing check names with links, then the output of `gh run view <runId> --log-failed`
    for each distinct GitHub Actions run among the failing checks (at most 3 runs). The log text is
    stripped of ANSI codes, redacted like other `gh` output, and truncated to the last 12,000
    characters in total, with a note when truncated. When no log is available (token transport,
    non-Actions checks) the message says so and lists only the checks.
  - Conflict: the base and head branch names and a request to merge or rebase the base branch,
    resolve the conflicts and push.
  - Review: each comment's author, file and line, the diff hunk's last lines and the comment body.
  Each follow-up ends with "Orvlet sent this because Watch this PR is on for #<n>."

## Fix in Checks

On an open pull request with at least one failing check, the Git pane's pull request section shows
**Fix in Checks** next to the checks summary. It works without a watch and sends nothing.

- The Host that owns the workspace builds the draft (`IGitService.getFailingChecksDraft({ workspacePath,
  workspaceIdentity?, number })`, `packages/services/src/git/fixChecksDraft.ts`): it reads the
  checks again, keeps the failing ones, and reads `gh run view <runId> --log-failed` for each distinct
  GitHub Actions run among them (at most 3), with the same ANSI stripping, redaction and 12,000-character
  tail as the CI follow-up above. The text starts with "Fix the failing checks on pull request #<n>.",
  lists each failing check as `workflow / name: <what the check reported>` with its link, then the logs
  (or why a log is not available). A read failure is returned as the GitHub error; no failing check is
  an error ("No check is failing on this pull request."). It is a read-only operation, also allowed for
  read-only task windows.
- The renderer appends the text to the composer of the pane's task (`taskId`, through the same
  composer event as Quote in reply, `dispatchComposerAppend`, without quote formatting), after any text
  already there. When that task's composer is not open, the text goes to the project's new-task
  composer (`requestComposerTextInsert`, never with `submit`). A toast says where it went. The user edits
  and sends it like any other message; nothing is sent, queued or started by the action.

Verification: `packages/services/test/fixChecksDraft.row1752.test.ts` (draft content, log
de-duplication per run, unavailable logs, errors, the Git service wiring),
`packages/ui/test/gitPanePullRequestFixChecks.row1752.test.tsx` (the button only for failing checks,
the request, the task composer and the new-task fallback) and
`packages/ui/test/fixChecksComposerAppend.row1752.test.ts` (the real composer hook appends the draft
for its own task only).

## Derived status

`derivePullRequestWatchStatus(facts)` returns one of, in this precedence:

1. `merged` — PR state merged.
2. `closed` — PR closed without merge.
3. `ci-failing` — at least one check failed.
4. `conflicts` — `mergeable = CONFLICTING`.
5. `changes-requested` — review decision `CHANGES_REQUESTED`.
6. `checks-pending` — at least one check pending.
7. `mergeable` — mergeable `MERGEABLE`, merge state `CLEAN` (or `HAS_HOOKS`/`UNSTABLE` absent a
   failing check), review decision `APPROVED` or none required.
8. `approved` — review decision `APPROVED`.
9. `review-pending` — anything else on an open PR (for example `REVIEW_REQUIRED`).

Without facts (before the first poll after start, or after an error) the status is `unknown`. The
task row in the sidebar shows a compact PR badge (icon and short label with the PR number in the
tooltip) for watched tasks, and the task header shows the same badge; both read the watch list from
the Host, not a second copy.

## Auto-merge

- Off by default. When **Offer to merge when ready** is on and the derived status is `mergeable`, the
  Host sets `mergeOffer: { headSha, method }` on the watch (it never merges by itself).
- The renderer shows a confirmation dialog: "Merge pull request #12?" with the title, base and head
  branch, the merge method and the head commit. **Merge** calls `confirmMerge({ watchId, headSha })`;
  the Host first re-checks live PR details and checks through `evaluateExactHeadMergeReadiness`
  (`specs/exact-head-merge-readiness.md`, row 1697) so any later commit, rebase, failing/pending
  check or unknown state refuses the merge with a reason before `gh pr merge <n> --merge|--squash|--rebase --match-head-commit <sha>`
  (token transport: `PUT /pulls/<n>/merge` with `sha`) runs. **Not now** calls `declineMerge`, which records `declinedMergeHead` so the same head is
  not offered again; a new head commit is offered again.
- The Agents page board's **Merge…** (Ready to merge column) only brings this same dialog to the
  front for its watch; it has no merge path of its own (`specs/agent-manager.md` "Board").
- There is no silent merge path and no "don't ask again" option. A failed merge is shown as an error
  and pauses nothing else.

## Settings

Settings → Automations shows a **Pull requests and triggers** group: **Check GitHub every** (seconds)
and **Stop after** (attempts per signal), with a note that polling happens only while a pull request
is watched or a GitHub-triggered automation is enabled, and that requests go from this computer to
GitHub through GitHub CLI or the saved token. **Open Automations** opens the Automations view.

## Snooze (row 3075)

A task with an active watch can be **snoozed until its pull request changes** (task context menu → **Snooze until pull request changes**; **End snooze** undoes it). It is stored on the watch record (`snooze`), so the Host that polls the pull request owns it.

- **Baseline.** Snoozing captures what the last poll read: state, review decision, whether a merge conflict exists, the review comment ids and the completed checks (`capturePullRequestSnoozeBaseline`, `@orvlet/shared/pull-request-watch`). A watch with no facts yet is polled first; a paused watch, or a pull request that has ended, cannot be snoozed.
- **While snoozed** the sidebar (Folders and Timeline) leaves the task out, and the watch sends **no follow-up turn**: the CI, review and conflict reactions are held. A snoozed task whose watch becomes paused (an error, or the user) is shown again, so a snooze never hides a task for good.
- **Wake.** Each poll compares the facts with the baseline (`detectPullRequestSnoozeWake`): a review decision (approved, changes requested), a new review comment or a new plain conversation comment (the issue comments on the pull request, read only while a snooze is active and baselined when the snooze starts, so the comments that already existed never wake it), a check that finished or finished differently, a merge conflict that was not there, or the pull request merged or closed. The snooze then becomes `woke` with the reasons and one sentence naming what changed (for example "CI / test failed."), and the watch **pauses** (reason `user`, or the existing `merged`/`closed`), so waking never runs the agent. The task returns to the sidebar with that note on its row and in one toast. **Dismiss snooze note** removes it; **Resume** (Git pane) clears the note and lets the watch react as usual.
- Limits: a plain comment on the pull request conversation (not on a diff line) and a review that leaves no decision are not visible to the poll, so they do not wake a task.

Executed: `pnpm exec tsx --test packages/shared/test/pullRequestSnooze.row3075.test.ts`; `pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/pullRequestWatch.test.ts` (the three `row 3075` tests: no follow-up while snoozed, wake with a check / comment / conflict / merge, a paused or ended watch is refused).

## Failure semantics

- Service calls return `{ ok: true, value } | { ok: false, error: { code, message } }`; the renderer
  shows the message. Nothing is swallowed: poll errors are stored on the watch and logged through the
  service logger without tokens or comment bodies.
- A corrupt store file is backed up (`backupCorruptFile`) and read as empty; the renderer shows the
  watches as missing, never as fabricated. If the backup fails, a write is refused and the file is left
  unchanged. Fields this build does not know (top level, settings and inside records) are kept on
  every write (`packages/services/test/pullRequestWatchStoreFile.test.ts`).

## Verification

`packages/services/test/pullRequestWatch.test.ts` runs the service with a fake `gh` on `PATH`, a fake
task gate and a recording sender: one follow-up for a new CI failure (with the failed log), no
second follow-up for the same signature, stop and notify after the attempt limit, no send while the
task waits for approval or runs, review comments sent one batch at a time with the cursor advanced
only after acceptance, conflicts, lease ownership, pause on error, and the auto-merge offer, confirm
(`--match-head-commit`) and decline. `packages/services/test/githubPullRequestEvents.test.ts` tests
the SSE event client and watch-service integration against a real local HTTP/SSE mock server: strict
origin pinning (refusing non-`github.com` hosts and unexpected `events_url` origins), `3xx` redirect
refusal without leaking credentials, bounded SSE frame parsing and debounced immediate watch wakeup,
45-second silence watchdog with an injectable timer, explicit `401`/`403`/`404`/`410`/`422`/`429`
backoff and automatic fallback to scheduled polling, offline suppression, and clean `AbortController`
+ `DELETE` teardown. `tests/pull-request-watch-status.test.ts` covers the derived status table.
