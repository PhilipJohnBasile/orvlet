# Unified multi-tracker Issues Hub

Implements T3 Code nightly parity Wave 1B (`WS-1B`): a unified multi-tracker Issues Hub, bidirectional task↔issue link persistence, and an 8-tool agent issue MCP toolkit on Orvlet's local-first architecture.

## Architecture and ownership

```text
UI / MCP tool -> IIssueService (Local Host) -> UnifiedIssueService -> IssueTrackerRegistry -> Driver
                                           ├── ProjectTrackerBindingsStore (standalone Linear bindings)
                                           └── ThreadIssuesStore (bidirectional task ↔ issue index)
```

- **Single state owner**: Each window's Local Host owns `IIssueService`, tracker credentials (through existing `ICredentialService` and `ForgeAuth`), standalone project tracker bindings, and the bidirectional `ThreadIssuesStore`. Main owns only native windows, process lifecycle, and MCP bridge relay/approval sheets; it never holds issue or task-link state.
- **Workspace identity invariant**: Project scopes and thread↔issue link partitions are keyed by `workspaceIdentity?.trim() || workspacePath` (`resolveWorkspaceKey`). Equal filesystem paths on different hosts never share bindings, scopes, or linked issues.
- **Backward compatibility**: `packages/services/src/git/gitIssueService.ts` (`IGitIssueService`) and `packages/services/src/linear/linearService.ts` (`ILinearService`) keep their existing contracts and storage intact. The Linear unified driver reuses `LINEAR_API_KEY_CREDENTIAL_KEY`, `resolveLinearEndpoint`, offline guards, and size limits from `linearService.ts` / `linearIssues.ts`.
- **Local-first and privacy**: Zero vendor telemetry, zero hosted webhooks or relays, zero hidden network retries. Issue titles, bodies, and comments are untrusted external data and are never logged with credentials or rendered as raw HTML.

## Multi-tracker model

`IssueTrackerRegistry` registers Git-host and standalone tracker drivers behind one `IssueTrackerDriver` contract:

| Tracker kind | Driver | Scope format | Key format | Transport / auth |
| --- | --- | --- | --- | --- |
| `github` | GitHub Issues | `owner/repo` | numeric string (`42`, display `#42`) | `gh api` or saved/env token REST API |
| `gitlab` | GitLab Issues | `group[/subgroup]/project` | numeric iid (`12`, display `#12`) | `glab api` or `PRIVATE-TOKEN` REST API |
| `forgejo` / `gitea` | Forgejo / Gitea Issues | `owner/repo` (with optional server subpath) | numeric string (`7`, display `#7`) | Saved/env `token` REST `/api/v1` or `tea api` |
| `azure-devops` | Azure DevOps Work Items | `organization/project` | numeric work item id (`101`, display `#101`) | `az boards` CLI (`az login`) or PAT REST API |
| `linear` | Standalone Linear | Team key (`ENG`) | Identifier (`ENG-123`) | Saved `linear:api-key` GraphQL API (`https://api.linear.app/graphql` or loopback `ORVLET_LINEAR_TEST_API_URL`) |

Each driver declares `capabilities` (`create`, `edit`, `comment`, `labels`, `assignees`, `linkedPullRequests`, `search`) and normalizes states into `{ category: "open" | "closed", name, closeReason? }`.

## Fork, upstream, and standalone scope resolution

For each project (`IssueProjectDescriptor`):

1. **Standalone tracker binding**: If a project has a standalone binding (such as Linear team `ENG`) in `ProjectTrackerBindingsStore`, that scope leads as `role: "standalone"`, `writable: true`, alongside the project's Git-host scopes.
2. **Git-host remotes**: `issueRemoteResolver` inspects configured Git remotes through the hardened `GitCommandProvider`:
   - A standard single-remote project resolves `origin` with `role: "origin"`, `writable: true`.
   - A fork with both `origin` and a distinct `upstream` remote resolves **both** scopes: `origin` as `role: "fork"`, `writable: true`, and `upstream` as `role: "upstream"`, `writable: false` (unless the project explicitly lists that scope in `writableScopes`).
   - Duplicate `(host, scope)` pairs across worktrees of the same repository or across Azure DevOps repositories sharing one project are deduplicated during listing using `issueCursorKey(host, scope)`.
   - When a project has multiple scopes (e.g., fork + upstream or Linear + GitHub), scope failures identify `projectTitle (scope)` instead of hiding healthy scopes.

## Strict `requireWritable` boundary

- **Read-only inspection**: `detail`, `comments`, and `resolveUrl` may read issues from upstream repositories, unbound Linear teams on the connected workspace, or external repositories on the same tracker/host through a project's credentials, returning `writable: false`.
- **Write refusal**: Every mutating operation (`create`, `comment`, `setState`, `update`) runs `requireWritable(ref, operation)` before invoking any driver write method.
  - A target whose `(tracker, host, scope)` does not match one of the project's writable scopes is refused with `IssueServiceError` (`code: "read-only"`).
  - For standalone Linear links resolved by URL, `resolveUrl` fetches the issue and verifies its canonical URL workspace matches the URL's workspace before returning it, preventing cross-workspace team-key collisions.
  - Driver writes additionally validate capability support and (for Linear) that the issue still belongs to the bound team.

## Bidirectional task↔issue link persistence

`ThreadIssuesStore` persists durable links in `<dataRoot>/thread-issues/v1/`:

- **Forward index (per workspace)**: `<sha256(workspaceKey)>.json`, written atomically with mode `0600` under a file lock. Stores up to 50 `ThreadIssueLink` entries per `taskId` with `tracker`, `host`, `scope`, `key`, `url`, `displayKey`, `title`, `source` (`"manual" | "agent" | "created"`), `workspacePath`, optional `workspaceIdentity`, `projectId`, and `linkedAt`.
- **Reverse index (cross-workspace)**: `reverse-index.json`, updated atomically under lock alongside each workspace mutation, mapping canonical issue identity `(tracker, host, scope.toLowerCase(), key.toLowerCase())` to all linked `{ taskId, taskTitle, projectId, workspacePath, workspaceIdentity?, source, linkedAt }` rows.
- **Idempotency**: Linking an already linked `(taskId, issueKey)` returns `alreadyLinked: true` without duplicating entries; unlinking a missing link returns `wasLinked: false`.

## Agent Issue MCP toolkit (8 tools)

Exposed in `apps/orvlet-cli/packages/cli/src/mcp-serve/issue-tools.ts` and relayed over Orvlet's local MCP bridge (`packages/shared/src/mcp-bridge-issues.ts`, `packages/desktop/src/main/mcpBridge/mcpBridgeIssues.ts`, `packages/ui/src/mcp-bridge/McpBridgeIssueRequest.tsx`):

1. `list_issues`: Lists issues for `projectId` (or open projects when omitted), filterable by `state` (`open` default, `closed`, `all`), `query`, `limit` (1–100), and `cursors` map. Returns `{ issues, nextCursors, errors }`.
2. `read_issue`: Addresses an issue by `url` or `key` (+ optional `projectId`). Returns identity fields plus `body`, `state`, `writable`, `capabilities`, `states`, `author`, `assignees`, `labels`, `createdAt`, `updatedAt`, `closedAt`, `comments`, `commentsTruncated`, and `linkedPullRequests`.
3. `create_issue`: Files an issue in a project's primary writable scope (`title`, optional `body`, `labels`, `assignees`). Requires user approval in Orvlet before calling the tracker.
4. `comment_on_issue`: Posts a comment on an issue addressed by `url` or `key`+`projectId`. Requires user approval in Orvlet and passes `requireWritable`.
5. `set_issue_state`: Transitions an issue to a state listed in `read_issue.states`. Requires user approval in Orvlet and passes `requireWritable`.
6. `link_issue`: Links an issue (`url` or `key`+`projectId`) to `threadId` (task id). Requires user approval when invoked by an external agent (`viaAgent: true`) and returns `{ ..., url, alreadyLinked }`.
7. `unlink_issue`: Removes a link from `threadId` without modifying the external issue. Requires user approval when invoked by an external agent (`viaAgent: true`) and returns `{ ..., wasLinked }`.
8. `list_thread_issues`: Lists all issues linked to `threadId` (read-only).

External write tools (`create_issue`, `comment_on_issue`, `set_issue_state`) and link-mutating tools (`link_issue`, `unlink_issue`) always carry `viaAgent: true` from `orvlet mcp serve`, so Main presents a native confirmation sheet naming the requesting client, target issue/project, and action before relaying to the window's Local Host. Refusal or timeout returns `refused` and mutates nothing.

## UI surfaces (`packages/ui/src/issues/`)

All surfaces obey `DESIGN.md` (`text-ui-*` typography scale, semantic color tokens, no raw HTML rendering of untrusted text, no native `<select>` in chrome, disabled controls preserve borders with `text-foreground-subtlest`):

- **`IssuesPage` (mounted via `packages/ui/src/settings/CrossProjectIssuesSection.tsx` in Settings → Git beside `CrossProjectPullRequestsSection`)**: Cross-tracker issue browser filterable by tracker/host, state (`SegmentedControl`: Open / Closed / All), saved named filter views (`SavedViewsMenu` per `specs/saved-filter-views.md`), and search query; shows fork and upstream scopes clearly with read-only badges, per-tracker sections, cursor **Load more** pagination, per-scope errors, optional writable-scope issue creation, and side-by-side detail panel.
- **`IssueDetailPanel`**: Shows scope, `displayKey`, tracker badge, `Read-only` badge when `!writable`, state transition menu (disabled with explanation when `!writable`), `IssueThreadLinks`, labels, assignees, plain-text description, linked pull requests (clickable side-by-side or external), comments with **Load older comments** pagination, and a comment form cleanly disabled when `!writable`.
- **`IssueLinkPreview`**: Hover preview card (`HoverCard`) that lazily reads issue details on open and displays scope, key, state, title, author, and read-only indicator.
- **`IssueThreadLinks` and `ThreadLinkedIssuesControl`**: Shows linked threads on an issue detail header and renders linked issue chips beside `LinkedPullRequestsControl` in the task header (`WorkspaceHeaderSections.tsx`), supporting hover preview, linking by URL/key, and unlinking.
- **`IssueProjectBindingsPanel`**: Toggleable panel inside `IssuesPage` allowing users to view `supportedTrackers()`, inspect saved standalone tracker bindings (`listProjectBindings()`), and bind or clear a standalone tracker scope (`setProjectBinding()`) per open project.

## Verification

- `packages/services/test/unifiedIssues.test.ts`: Multi-tracker registry (GitHub, GitLab, Forgejo/Gitea, Azure DevOps, Linear), fork+upstream scope listing and failure attribution, strict `requireWritable` refusal on external and upstream repos (while allowing read-only inspection), Linear canonical workspace URL check, and bidirectional thread↔issue link/unlink persistence with workspace-identity isolation.
- `apps/orvlet-cli/packages/cli/test/mcp-serve-issues.test.ts`: All 8 issue MCP tools over the stdio MCP server and Unix bridge socket, verifying `url` vs `key`+`projectId` targeting, `read_issue` fields, cursor pagination, `viaAgent: true` propagation, and approval refusal propagation.
- `packages/desktop/test/mcpBridgeIssues.test.ts`: Main-side bridge approval gating for write tools (`create_issue`, `comment_on_issue`, `set_issue_state`, `link_issue`, `unlink_issue`) vs unprompted reads (`list_issues`, `read_issue`, `list_thread_issues`).
- `packages/ui/test/issuesHub.test.tsx`: Rendered tests for `IssuesPage`, `IssueDetailPanel` (including `!writable` disabled controls), `IssueLinkPreview`, and `IssueThreadLinks` / `ThreadLinkedIssuesControl`.
- Static gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, and `pnpm spec:lint`.

Writable issue details offer inline edits to title, description and supported labels and assignees. Saving submits changed fields through the issue service. Failed saves preserve the draft.

GitHub issue details expose repository planning statuses when available.
Selecting one uses its provider ID and the existing approved state-change
command. REST open, completed and not-planned transitions remain available.
Unsupported planning schemas leave the REST states available. A failed
planning mutation does not trigger a REST mutation.

A standalone Linear binding can include additional team scopes. Creating an
issue requires an explicit scope when multiple Linear teams are eligible.
A key-only MCP request also selects its scope explicitly when several Linear
teams are bound. A Linear URL resolves to a bound account only when the
provider's canonical issue URL verifies the workspace and key.
