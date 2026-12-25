# Start a task from an issue

The Git pane offers **Issue task** for the selected repository folder. The user selects GitHub or
GitLab and a named Git remote (default `origin`), reads and reviews its host/project locally, then explicitly loads one page of open issues, selects an issue,
and reviews its title, full bounded body, forge host/project and canonical issue URL as plain text.
Issue content is untrusted data: no HTML, images, links, commands or embedded instructions execute.

## Ownership and boundaries

- The owning Host's existing `IGitService` reads remote configuration with the hardened Git command
  provider and makes read-only `gh api` or `glab api` calls using that Host's existing CLI login.
  No credential is requested, fabricated, saved or logged. No issue/comment is posted or edited.
- The contract validates workspace path, optional identity, forge, remote name, page and issue
  number. Repository host/project are derived from that named remote before any network request. List and preview requests must match
  the previously displayed host/project exactly; a changed remote is refused. GitHub pull requests
  returned by the issues API are excluded. GitLab nested namespaces remain intact.
- The UI selects services through `useWorkspaceServicesResolution` with path, remote session ID
  and identity. A disconnected remote cannot fall back to the local Host. Results are scoped to the
  dialog's captured target; stale list/preview responses cannot replace newer results.
- Issue tasks work for local and connected remote projects. For a remote project, the exact
  `remoteSessionId` selected by service resolution owns repository reads, the second issue read and
  worktree creation. The request includes the parent `workspaceIdentity`; the Host records that
  parent identity in worktree metadata. A missing/disconnected owner or inconsistent identity/remote
  target refuses the operation; it never falls back to a local Host or matches by path alone.

## Review and creation order

The review includes the active workspace, forge host/project, issue text, editable branch slug
(with the existing configured prefix shown), base ref and a separately typed user instruction.
Only **Create worktree and start task** authorizes the local worktree mutation. Before creation,
the issue is read again on the selected Host and compared to the reviewed digest; a changed issue
requires a new preview and confirmation. There is one in-flight operation per dialog. Closing or
switching workspace invalidates pending reads; a create in progress cannot be dismissed through
the dialog.

The owning Host's existing `createWorktree` path then creates a managed checkout and branch,
without carrying uncommitted changes or copying include files. All normal repository/folder trust
and environment setup behavior remains in force. The source checkout and all dirty/untracked files
remain intact. For a local project, the returned worktree path becomes the new local workspace. For
a remote project, the UI derives the child identity with
`buildRemoteWorkspaceIdentity(worktreePath, the same RemoteTarget)` and opens that path as a new
workspace tab with the same target and resolved `remoteSessionId`. `workspaceIdentity` keeps the
child distinct from its parent and from another remote connection with the same filesystem path;
the session ID routes the immediate request to the owning Host, while the target and stable identity
allow the existing remote-tab lifecycle to reconnect it. No task, draft, provider, permission or
conversation state is copied from the parent. The actual branch is shown.

The task starts through the existing suggested-task/Quick Entry admission path on that same Host,
preserving its runtime owner/lease and approval handling. The Host persists its normal task index
under the child identity. A request being accepted by the shell is reported as requested, not proof
of model execution. The prompt quotes issue data inside an escaped untrusted-data block and places
the user's separate instruction outside it.

If task opening fails after creation, the new worktree and branch are kept and their path is shown.
The dialog retains the path, child identity and owning remote target/session route so retrying task
opening reuses the same worktree rather than creating another one. A disconnected owner fails
closed; after reconnection, the child identity is routed through the existing remote-tab lifecycle.
No automatic deletion, reset, stash, checkout switch, commit, push or cleanup occurs.

## Bounds and verification

Each explicit list action fetches at most 50 records and one page (page 1–100). A CLI request has a
30-second timeout and 4 MiB output bound. Preview bodies exceeding 128 KiB or titles exceeding 1 KiB
are refused with an error, never silently truncated into an approved prompt. Errors do not expose
raw CLI output or credentials. There is no polling, hidden pagination or network retry.

Fake-forge tests verify argument arrays, endpoint scoping, malformed/oversize responses, changed
remote identity and pull-request exclusion. UI/orchestration tests verify preview-before-mutation,
changed-issue refusal, owning-Host worktree creation, fail-closed incomplete remote routes,
recoverable task-opening failure and exact child launch identity. A simulated owning-Host runtime
fixture verifies that the child identity persists through v4 admission and SQLite; it does not
qualify SSH transport or Electron navigation. Real forge login, real terminal credential handling,
actual Electron task execution and remote project creation remain separate acceptance gates.

API references: [GitHub issues](https://docs.github.com/en/rest/issues/issues),
[GitLab project issues](https://docs.gitlab.com/api/issues/).

### Disposable repository qualification

The rendered picker is exercised with the production `createGitService` facade and managed worktree
service against a disposable Git repository. It verifies the actual branch/checkout, unchanged
staged/unstaged/untracked source state, retained worktree after task admission failure, and a retry
that opens that same checkout without creating a second branch/worktree. Fixture files are removed
only after the test; no working repository or user profile is used.

The protocol qualification uses that prepared worktree path and prompt with real v4
`createSession`/`sendText` commands, a scripted loopback model and an isolated SQLite profile.
It checks accepted admission, the completed answer, persisted workspace identity and escaped issue
provenance. This qualifies the protocol boundary separately from a real Electron window's navigation.

The remote task runtime fixture uses a disposable local Git repository to stand in for an owning
Host. It verifies the production worktree service receives the parent identity, derives a distinct
child identity from the same target, preserves dirty source files, and persists the child identity
through v4 admission. It is not a real SSH connection or a remote desktop acceptance test.

## Captured issue evidence cards (row 1445, first increment)

The existing issue preview response is the supported structured issue schema. After an explicit
preview read, the dialog captures the query time and renders a passive card with title, status,
forge host (source/tenant), project, canonical URL and issue number (stable identity), revision
digest and source update time. Rendering never reads a connector or mutates connector state.
Unknown, malformed or oversized data has a readable refusal; the existing plain issue review
remains available when an issue cannot form bounded selectable evidence.

The hook owns the captured preview and selected excerpt indices for this dialog only. The pure
UI projection validates the public GitIssuePreview response, HTTPS URL scope and bounds. At most
32 complete paragraphs of up to 4096 characters can be offered; selected evidence is limited to
16384 characters. No excerpt is silently truncated. There is no global registry or new task store.

The user may explicitly select excerpts and choose investigation mode. The existing final
creation button remains the sole authorization for worktree creation and task admission. The
investigation prompt includes a fixed instruction to investigate and report without implementation
or connector writes, then quotes only selected evidence and captured provenance as escaped
untrusted data. It reuses the same owning-Host second issue read, digest comparison, workspace
invalidation, remote identity/session route, one-operation guard and retained-worktree retry.
Selection indices, captured revision and evidence bounds are checked again before mutation.
A changed issue, workspace switch or disconnected owner refuses creation. The default existing
implementation flow remains available when investigation mode is not selected.

This increment covers the existing GitHub/GitLab issue schema only. Error/analytics result schemas,
MCP connector cards and real connected Electron/SSH/forge acceptance remain separate gates.
Fixture schema, rendered dialog and disposable Git tests do not establish those gates.
