# Session and pull request links

Ledger rows 1864 (resume the session that created a pull request) and 1827 (Auto-archive after PR
merge or close). Extends `specs/pull-request-watch.md`, `specs/task-quick-actions.md` §2 and
`specs/session-search.md`.

## What a link is

A session is **linked** to a pull request when one of its Bash tool calls ran `gh pr create` and the
command finished successfully with the new pull request's address in its output. Nothing else links:
a command that only mentions an address, `gh pr view`, or a failed `gh pr create` creates no link.

The rule is `detectCreatedPullRequest(command, output)` in `@orvlet/shared/pull-request-reference`:
the command line contains `gh [-R|--repo <repo>] pr create` (also through an absolute path to `gh`),
and the last `https://<host>/<owner>/<repo>/pull/<n>` address in the output is the pull request.
A `PullRequestLink` is `{ host, owner, repo, number, url }`; the host is lowercase and the address is
rebuilt in the canonical form, so GitHub Enterprise hosts work.

Links live in two places that serve different surfaces:

- **Session entry** `runtime/pull_request_link` in the agent's SQLite session store (id
  `pr-link:<session>:<host>/<owner>/<repo>#<n>`, `touchSession: false`). The Bash handler writes it
  after a successful `gh pr create` (`bash-pull-request-link.ts`); a subagent's call is recorded on
  its root session, the one a person can resume. The CLI and the agent runtime in the desktop app
  use the same store.
- **`pullRequests` in the task's index metadata** (`tasks-index.sqlite`, `meta_json`), set by the task
  index syncer from the Bash results in the task's transcript whenever it syncs a snapshot (at most 20
  links per task). A write without links keeps the links recorded earlier. Sessions-index does not carry
  `pullRequests`, and the sidebar refetches index metadata only for `task_meta_changed`, so the sync that
  first records a task's links (or changes the recorded set) broadcasts `task_meta_changed` even when it
  ran for a status change; an unchanged re-sync keeps the caller's reason. Without this, surfaces that
  read the index metadata (for example the thread details card, row 3196) would not list a pull request
  the task just created until an unrelated refresh.

A link-set notification is recorded only after the task-index write succeeds. A failed write must
not consume the next successful sync's metadata refresh or linked-PR callback. The existing callback
is notification-only: synchronous throws and asynchronous rejection are logged and cannot prevent
the accepted metadata change from reaching subscribers. Initial grouped-order creation still has
`task_created` precedence.

## Resume by pull request (row 1864)

A *reference* is what a person pastes: a pull request address (`https://host/owner/repo/pull/12`,
also with `/files` or a query), `owner/repo#12`, or a number (`12`, `#12`, `PR 12`). Anything else,
including a session id, is not a reference (`parsePullRequestReference`).

- **Command line and `/resume`.** `orvlet --resume <reference>` and `/resume <reference>` find the
  session that created the pull request and resume it. A full reference matches that repository
  (case-insensitive, host compared when the reference names one) in any directory. A bare number
  matches the sessions of the current directory; if the links found name more than one repository
  the command fails and lists them ("Use the full pull request address."). With several sessions for
  one pull request the most recently updated root session wins. With none: "No session is linked to
  pull request <text>. A session is linked when it creates the pull request with gh pr create."
- **Resume picker.** `/resume` lists each session's pull requests (`PR owner/repo#12`) and adds the
  address, `owner/repo#12` and `#12` to the keywords its "Type to filter" box matches, so pasting any
  of them filters to the session and Enter resumes it.
- **Desktop task search.** The command palette's `#` search and `SearchSessions` treat a pasted
  reference the same way: the tasks whose `pullRequests` match follow the text matches (a bare number
  matches any repository of the workspace), with the snippet `Pull request: owner/repo#12`. Workspace
  keys isolate results as for every search; a remote identity never matches a same-path local task.
  Opening the found task is the normal result action.

## Auto-archive after PR merge or close (row 1827)

**Settings → Automations → Auto-archive after PR merge or close** is `autoArchiveOnPrEnd`
(`specs/task-quick-actions.md` §2): off by default, the default for new watches, and now also the
switch for pull requests a task created.

- When the setting is on and the task index syncer reports that a local task created pull requests,
  the Host (`adoptLinkedPullRequests`) gives the task a **status-only watch** if it has no watch: the
  newest link in the workspace's own GitHub repository (host, owner and repository compared with the
  workspace remote), no reactions, no auto-merge, `autoArchive.enabled: true`. A link into another
  repository, a remote workspace, a pull request that is not open when found, a missing GitHub
  remote and a task that already has a watch (its settings are never changed) adopt nothing.
- The watch is polled like any other (GitHub CLI or saved token, the configured interval). It sends
  no follow-up. The task row and header show the usual PR badge.
- When the pull request merges or closes, the existing path runs unchanged: the poll pauses the watch
  with reason `merged` or `closed` and marks the archive `pending`; the window's coordinator claims it
  once and archives with the sidebar's guards and Undo. **A task that is running is never archived**
  (`skipped-running`, no confirmation), nor one with uncommitted worktree changes (`skipped-dirty`)
  or created by an automation (`skipped-scheduled`).
- Turning the setting off stops adoption; existing status-only watches stay until removed in the Git
  pane.

Limits: a link is recorded only for pull requests created through the agent's Bash tool; a pull
request created in the Git pane's dialog or in a browser is linked only by watching it. A pull
request that ended before the task was synced is not archived retroactively.

## Verification

- `packages/shared/test/pull-request-reference.row1864.test.ts`: references, matching, created-pull-request
  detection.
- `apps/orvlet-cli/packages/bootstrap/test/session-pull-request-links.row1864.test.ts`: a real app with a
  scripted model and a fake `gh` creates a pull request; the session entry, lookups by address,
  `owner/repo#N` and number, `--resume` resolution (and refusals), the picker's keywords and the TUI's
  session list.
- `packages/services/test/taskSearchByPullRequest.row1864.test.ts`: desktop task search by pull request,
  carry-over, workspace isolation, the syncer recording links and reporting them once, and the first
  recording sync broadcasting `task_meta_changed` (row 3196) while an unchanged re-sync does not.
- `packages/services/test/pullRequestWatch.test.ts` (rows 1827 tests): the status-only watch, no
  follow-ups, the merge making the archive pending and claimable once, and every case that adopts nothing.
- Not run: real GitHub (`gh` is faked) and an Electron session.
