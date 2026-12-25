# Linked pull requests

Ledger row 3048. Extends `specs/session-pull-request-links.md` (the pull requests a task created, found
in its transcript) and `specs/pull-request-watch.md` (one watched pull request per task). A task can now
link **several** pull requests, including pull requests of **other repositories on the same host**, and
show them in one panel.

## What is stored

The Host keeps, per workspace and task, a list of up to 20 links in
`<data root>/linked-pull-requests/v1/<hash of workspace key>.json` (workspace key =
`workspaceIdentity?.trim() || workspacePath`; equal paths on different hosts never share a file). A link has
the host, owner, repository, number, address, title, head and base branch, a state, when it was linked and
last read, and its origin: `detected` (the task's `gh pr create` output, `session-pull-request-links.md`) or
`manual` (the person linked it). The list also remembers **unlinked** keys so a removed detected link does
not come back from the transcript.

Services (`IGitService`): `listLinkedPullRequests` (adds detected links once, reads nothing from GitHub),
`linkPullRequest`, `unlinkPullRequest`, `refreshLinkedPullRequests`. A link is added from an address,
`owner/repo#12` or a number (the project's repository). The host must be the project's own host
(`readLinkedPullRequest`: `gh pr view --repo host/owner/repo`, or the REST API with a saved token); a
different host, an unknown number or a duplicate is refused with a message and changes nothing.

## Header and panel

The task header shows a **Linked pull requests** button: `#12` for one link, `Stack of 3` when one stack
covers every link, `#12 +2` otherwise (the first open link plus the count of the others). Its panel groups
**stacks** (same repository; each layer's base is the previous layer's head), lists the other links, shows
each link's state, offers **Unlink** per link and **Link** (address, `owner/repo#12` or number), and has
**Refresh**. When every link has ended the panel says so.

## States, refresh and auto-settle

| State | Meaning | Read by refresh |
|---|---|---|
| open | open on the host | every refresh |
| merged | merged (transient) | settles at once |
| closed | closed unmerged | manual refresh only (it can be reopened) |
| settled | merged, or closed for 24 hours; keeps `endedAs` | never |

An automatic refresh (`trigger: "auto"`) reads open links only; **Refresh** in the panel (`manual`) also
reads closed links. A closed link that is open again becomes open. A link that cannot be read keeps its
state and is reported under the list; nothing retries. Nothing polls in the background and nothing archives
a task: the row 1827 auto-archive keeps its own watch.

## Pull requests across projects

Git settings → **Pull requests across projects** (row 3202; Git settings open from a project's menu →
**Git & worktrees** in the current layout, Settings → Git in the classic one) lists every open project's pull requests in
one place, with an Open / Closed / All filter and Refresh. It reuses the same cached `listPullRequests`
read as the task's Git pane; a project that cannot list (not signed in, no GitHub remote, a remote
workspace that is disconnected) is named with its reason instead of disappearing. Rows open the pull
request's address in the system browser. The per-task pane keeps the Code tab, merge and review actions.
A row's key includes the project and repository, so the same pull-request number in two projects stays two
rows (`packages/ui/test/crossProjectPullRequests.row3202.test.ts`).

## Limits

Remote workspaces do not show the control. Links are not shared between tasks. The watch (one pull request
per task, follow-ups) is separate.

## Verification

- `packages/services/test/linkedPullRequests.row3048.test.ts`: linking, other repository, other host
  refused, stack grouping, unlink, detected links, refresh rules, settle after a day.
- `tests/fixtures/linked-pull-requests-real-app.row3048.mjs`: Electron against a fake `gh`.
- `packages/ui/test/crossProjectPullRequests.row3202.test.ts`: cross-project grouping, ordering and a
  failed project named instead of dropped.
- `tests/fixtures/cross-project-pull-requests.row3202.mjs`: Electron with a fake `gh` — two projects
  sharing pull-request number 7 stay two rows, a project with no GitHub remote is named, the state
  filter and Open are exercised. No GitHub sign-in is involved.
