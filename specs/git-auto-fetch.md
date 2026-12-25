# Background Git fetch

Ledger row 3205. Orvlet can fetch the remotes of the open repository on an interval so the branch's ahead/behind status
stays current. Without it, status changes only after a user action or a pull-request poll.

## Setting

**Settings → Git → Fetch remotes in the background**: Off, or every 5, 15, 30 or 60 minutes. Stored as
`gitWorkflow.autoFetchMinutes` (`0` or absent is Off). The default is Off because a fetch contacts the remote, and
Orvlet adds no network traffic the user did not choose. There is no separate "background profile" in Orvlet; this
setting is where the interval comes from. An invalid stored value reads as Off.

## Behavior

- While a project's window is visible and its Git pane data is current, `useGitAutoFetch` fetches that repository's remotes once
  per interval, and refreshes the Git state when the fetch succeeded. The first fetch happens right after the project
  becomes visible, then at most once per interval.
- It uses the same call as the branch picker's Fetch button (`fetchRemoteBranches`): every remote, `--no-tags --prune --quiet`,
  `GIT_TERMINAL_PROMPT=0`, with a timeout. It never asks for credentials, never pushes and never changes the working tree.
- One fetch at a time. A hidden window does not fetch. A repository without remotes is skipped.
- A failure is logged once and waits for the next interval; there is no retry loop or backoff storm.
- Remote (SSH) workspaces fetch on their own Host through the same service call.

## Verification

- `packages/ui/test/gitAutoFetch.row3205.test.ts`: interval choices, scheduling rules.
- `tests/git-auto-fetch.row3205.electron.mjs`: the real app with a disposable repository whose only remote is a local bare
  repository: with the setting Off nothing is fetched; after choosing 5 minutes in Settings, the first fetch runs at once and a commit pushed
  to the bare remote from another clone shows up as "behind" in the Git pane without any user action. The repeat interval
  itself is covered by the unit test (a real 5-minute wait is not run).

## Trust

A fetch runs at the `user-action` hardening level (transports and the user's own credential
helpers are allowed; the read level forbids every transport). A repository whose configuration
names its own programs still needs the user's trust decision first: the fetch then reports that
reason as a failed fetch and tries nothing, and the background fetch simply waits for the next
interval. The explicit Fetch button surfaces the same message where the user can act on it.
