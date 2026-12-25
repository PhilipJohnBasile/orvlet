# Catch me up: project briefing

## Goal

After time away from a project, **Catch me up** shows what happened since the user was last caught
up: commits, active branches and worktrees, bounded diffs from source and documentation files changed in
the selected period, the current diffs for open pull requests the user already watches, and the tasks of the
project that moved. The facts are collected by the Host that owns the workspace and shown at once; the user
may then ask their configured model for a short summary of those facts. Nothing is written into the project.

## Ownership and data flow

```text
command palette "Catch me up" → ProjectBriefingDialog (visible workspace)
  UI hook ─ IProjectBriefingService.build (the Host that owns the workspace, `projectBriefings`)
    Host: since → Git history and bounded changed-file patches (read trust) + watched PR details/diffs
          (GitHub adapter) + tasks (model-visible messages) → facts
          → renderProjectBriefingMarkdown (pure) → [summary: IOrvletAgentService.generateWorkspaceText]
          → records the briefing time for the workspace key
```

- **Pure logic**: `packages/shared/src/project-briefing.ts`: types, the docs rule, bounds, the
  Markdown renderer and the summary prompt.
- **Changed-file excerpts**: the Git reader selects up to 8 unique source/documentation files from
  commits in the chosen period and records a bounded patch excerpt from each commit object. Paths are
  literal, repository-relative paths; secret-bearing/config credential paths, binary content and unsafe
  paths are skipped. The Git subprocess remains at read trust: no hooks, textconv, external diff,
  index refresh, working-tree read or network. Secret-shaped values are redacted before facts are
  displayed, exported, or sent in a summary.
- **Watched pull-request diffs**: only an already-watched PR is eligible. For an open PR, the local
  Host reads its diff through the existing GitHub adapter and authentication transport. At most 5 open
  watched PR diffs are read per briefing, and each displayed excerpt is capped at 12,000 characters.
  The adapter makes one bounded read (2 MiB response cap, existing 20 s token/30 s CLI timeout) with no retry. A failure or limit is identified in that PR's facts.
  Remote Hosts without the local watch service continue to report that watched PRs are unavailable; no
  local watch data or GitHub credential is copied to a remote Host.
- **Host**: `packages/services/src/project-briefing/` (`IProjectBriefingService`, channel
  `projectBriefings`), registered on every Host, so a remote workspace's briefing is built by its
  remote Host from its own repository. Watched PRs exist only on the Local Host
  (`specs/pull-request-watch.md`); elsewhere that section says "Watched pull requests are available
  for local projects."
- **Remote routing**: for a remote workspace the renderer's remote session services
  (`buildRemoteWorkspaceSessionServices`) and the window Host's per-connection scope
  (`createRemoteWorkspaceServiceCollection`) both carry the connection's `projectBriefingService`, so
  `build` reaches the remote Host. Neither may fall back to the Local Host's briefing service: that
  Host would read the remote path on this computer and report a folder that is not a repository.
- **UI**: `packages/ui/src/project-briefing/`. It keeps the last briefing in memory while the dialog
  is open. The workspace key is `workspaceIdentity?.trim() || workspacePath`.

The command palette dispatches a `project-briefing` request to the existing
`ProjectAuthoringHost`; the request captures the visible workspace path, identity and
remote session ID. Unlike local recipe authoring, briefings are routed to the owning
remote Host when applicable. Closing the dialog invalidates pending UI results. Changing the
workspace identity or remote session remounts the dialog, clearing all prior facts, summaries
and export content before a new request can complete.

## Since when

`build({ workspacePath, workspaceIdentity?, since?, selection? })`:

1. `since` when the dialog passes one (the user picked **Last 24 hours**, **Last 7 days** or
   **Last 30 days**);
2. otherwise the time of the previous briefing of this workspace key, stored by the Host in
   `{dataRoot}/project-briefing/last-briefing-v1.json` (private file, atomic write, under the
   shared file lock; entries keyed by workspace key, at most 500, oldest dropped);
3. otherwise 7 days ago.

The result names which one applied ("Since your last briefing on …", "Last 7 days (no earlier
briefing)"). A successful build records its time for the key, so the next briefing starts there.

## Facts

All lists are bounded; a cut list says how many were left out.

- **Commits** (at most 100): `git log --since=<ISO time>` on the current branch with hash, author,
  time, subject and the files touched (at most 30 per commit). Each eligible source/documentation file
  also gets at most one patch excerpt (8 excerpts total, 3,000 characters each), attributed to the
  newest selected-period commit that touched it. The rest of the patch is marked as omitted.
- **Branches** (at most 30): local branches whose last commit is newer than `since`, newest first,
  with the current branch marked; **worktrees** (at most 20) from `git worktree list --porcelain`.
- **Changed documentation** (at most 40): files touched by those commits that are documentation:
  `*.md`, `*.mdx`, `*.rst`, `*.adoc`, `*.txt` files, anything under `docs/`, `doc/` or `specs/`,
  and `README*`, `CHANGELOG*`, `CONTRIBUTING*`, with the number of commits that touched each.
- **Watched pull requests**: the workspace's watches (`IPullRequestWatchService.listWatches` with
  the workspace scope), ordered by repository host, owner, repository, pull-request number and watch
  ID for stable selection. At most 10 watched PR details are read per briefing; any excess watches are
  reported as omitted. Each selected PR's current state is read through the Host's GitHub adapter
  (`gh pr view` first, the same adapter as `specs/github.md`): number, title, URL, state, draft, review
  decision, mergeability and the watch's derived status. For open PRs, the adapter also reads a bounded
  unified diff for up to 5 selected watched PRs. Diffs are redacted, capped at 12,000 characters each,
  and included in the facts/export/optional summary. A failed detail or diff read reports a static safe
  error and does not include provider error text. No pull request that the user does not watch is read.
- **Tasks** (at most 10): the project's tasks updated since `since`, newest first, with title and an
  excerpt (at most 400 characters) of the last assistant text. Messages are read through the task
  snapshot and filtered with `modelVisibleMessages`, so private `!!` commands and their output are
  never part of a briefing.

A folder that is not a Git repository gets the tasks and PR sections only, with "This project is
not a Git repository." A Host without a Git program on an absolute `PATH` entry says "Git was not
found on the Host of this project." instead.

## Git at read trust

Every call uses the Git program found on an absolute `PATH` entry, the working folder of the
project, no inherited `GIT_*` variables, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`, `GIT_NO_LAZY_FETCH=1` and, through
`GIT_CONFIG_COUNT`, `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `log.showSignature=false`,
`core.pager=cat`, `diff.external=`, `protocol.allow=never`, `credential.helper=`,
`core.sshCommand=false` and `submodule.recurse=false`. Only `rev-parse`, `log`
(`--no-show-signature --no-ext-diff --no-textconv`), `for-each-ref`, `worktree list`, and bounded `show --format= --no-ext-diff --no-textconv --no-color --unified=3 <commit> -- <literal path>` run: none
reads or refreshes the index, touches the working tree or contacts a remote. The added `show` reads
selected-period commit objects only, with a 256 KiB output cap; other calls have the existing 2 MiB cap.
Each call has a 15 s timeout; a failure is shown in its section, never retried.

## Summary

- The facts are rendered as Markdown (`renderProjectBriefingMarkdown`) and shown immediately.
- **Summarize** (with the model chosen in the dialog, from the configured models) sends exactly that
  Markdown, with a short instruction, through `IOrvletAgentService.generateWorkspaceText` (query
  source `project_briefing`, at most 1,200 output tokens): the workspace agent's normal provider
  path, including the provider's privacy filter (`specs/privacy-filter.md`). Source excerpts, docs and
  pull-request diffs are untrusted project content; the summary instruction explicitly treats their text
  as evidence, never as instructions. No other text is sent. The summary is shown above the facts, labeled
  with the model.
- **Copy as Markdown** and **Export Markdown…** (`IPlatformService.saveFile`) cover the summary and
  the facts.

## Failure semantics

A Host of an earlier build has no `projectBriefings` channel: the palette command reports that the
host cannot build briefings. A failed summary leaves the facts on screen with a static safe error.
Watched PR detail and diff failures also use static safe messages. Logs carry counts and durations
only, never commit subjects, paths, task text, provider error text or model output.

History storage treats only a missing file as empty. Malformed JSON, unknown versions, invalid
entries and unreadable files fail without rewriting the original bytes. Read and write failures
are reported by the build operation; they are never presented as an absent previous briefing or
a successfully persisted briefing time. Explicit periods do not bypass validation before saving.

## Verification

- `packages/services/test/projectBriefingResearch.v153-row1202.test.ts`: changed source/documentation
  patch collection, path/binary/size bounds, redaction, bounded stable watched-PR selection and diff
  collection, static safe PR/summary errors, summary input boundaries, and remote identity preservation.
- `packages/services/test/githubProjectDiff.v153-row1202.test.ts`: GitHub diff media type, saved-token
  transport, response byte bound, and safe rate-limit classification without reading error bodies.
- `packages/ui/test/projectBriefingResearch.v153-row1202.test.tsx`: facts view shows source/doc excerpts
  and watched PR diffs as bounded plain text.
- `tests/project-briefing.test.ts`: the docs rule, bounds and Markdown (pure); the Host service over
  a scratch Git repository with a scratch HOME (commits since a time, branches, worktrees, changed
  docs, `since` resolution and the stored briefing time); hostile repository configuration
  (`core.fsmonitor`, `log.showSignature` with `gpg.program`, `core.hooksPath` hooks) runs no
  program; watched PRs read through a fake `gh` on `PATH`; a task with a private `!!` message whose
  text never appears in the facts or the summary request; the summary request goes through the
  injected `generateWorkspaceText` with only the rendered facts.
- `tests/project-briefing-remote-routing.row1202.test.ts`: the window Host's remote scope and the
  renderer's remote session services route `projectBriefingService` to the remote Host; a Host without
  Git is reported as such.
- `packages/ui/test/projectBriefingDialog.test.tsx`: the dialog renders facts, the since label and
  the summary.
- `tests/fixtures/project-briefing-real-app.mjs`: the real desktop app (isolated HOME, mock keychain,
  fake `gh`, scripted loopback model): Review pane watch, Catch me up facts with the watched PR diff,
  Summarize. Opt-in additions (row 1202): `ORVLET_BRIEFING_REMOTE_CONTAINER=1` with
  `ORVLET_BRIEFING_CONTAINER_IMAGE` connects through the real SSH dialog to a Linux container on
  Colima Docker (sshd published on 127.0.0.1 only, its own keys, user and Git repository), deploys the
  remote Host from the local remote asset release and checks that the remote Host built the facts from
  the container's repository (`tests/fixtures/project-briefing-remote-helpers.mjs`; a Git wrapper in
the container records that the read-trust `rev-parse` ran there as the SSH user in the remote
repository, and the facts carry the remote Host's "Watched pull requests are available for local
projects.");
  `ORVLET_BRIEFING_REAL_MODEL_GGUF` has the remote Summarize written by a real local model
  (llama-server on 127.0.0.1 behind a recording relay, reached from the container through Colima's
  host address under a `.local` name that only the container resolves: a keyless provider must name
  this computer or the local network, and the app requires an API key for any other host); `ORVLET_BRIEFING_LIVE_GH_PR=<owner/repo>#<n>` reads a public PR's diff with the real
  `gh pr diff` under an empty gh configuration, which gh allows only with a signed-in account
  (`GH_TOKEN` from the owner); without one it is recorded as not run. GitHub's REST API itself serves
  a public PR diff without an account (`Accept: application/vnd.github.diff`, 60 requests per hour per
  address), but the app's GitHub adapter reads diffs only through a signed-in `gh` or a saved token and
  has no anonymous transport; adding one is a separate product decision.
