# Agent PR, CI, Stack-Merge & Review-Guide MCP Toolkit

Workstream `WS-1A` (T3 Code Nightly Parity Wave 1A). Extends `specs/mcp-server-mode.md`, `specs/github.md`, `specs/github-pull-request-stacks.md`, `specs/exact-head-merge-readiness.md`, `specs/review-guide.md`, `specs/linked-pull-requests.md`, and `specs/pull-request-watch.md`.

## Goal

Give agents connected to `orvlet mcp serve` a complete, typed, bounded 18-tool MCP toolkit for pull requests, CI logs and reruns, GitHub stack merges, AI review guides, thread-to-PR links, and PR watches—built directly on Orvlet's existing Local Host services rather than shelling out to raw `gh`/`glab` commands or duplicating forge logic.

Every mutating PR, review, CI rerun, merge/stack-merge, and PR-watch start operation preserves Orvlet's mandatory user confirmation gate in Main before any write reaches a window or Local Host.

## Ownership & Architecture

```text
MCP client ── stdio (MCP) ──> `orvlet mcp serve` (`apps/orvlet-cli/packages/cli/src/mcp-serve/pr-ci-tools.ts`)
                                 │  validates MCP arguments, enforces subagent watch refusal,
                                 │  calls one typed bridge method per tool call; holds no state
                                 ▼
            Unix socket + token ──> Main (`packages/desktop/src/main/mcpBridge/mcpBridgePrCi.ts`)
                                     │  validates against `@orvlet/shared/mcp-bridge`, resolves target
                                     │  window by workspace key / taskId, enforces subagent refusal,
                                     │  shows mandatory native confirmation sheet on all mutations
                                     ▼
                  Window renderer (`packages/ui/src/mcp-bridge/McpBridgePrCiRequest.tsx`)
                                     │  routes by `workspaceIdentity?.trim() || workspacePath` to
                                     │  this window's Local Host RPC services (no direct repo/fs I/O)
                                     ▼
            Local Host (`IGitService` / `IPullRequestWatchService` in `packages/services/src/`)
                                     │  reuses `githubService.ts`, `pullRequestMerge.ts`,
                                     │  `pullRequestStackMerge.ts`, `reviewGuide.ts`,
                                     │  `linkedPullRequests.ts`, `pullRequestWatchService.ts`
```

- **Single owners**:
  - Local Host (`packages/services/src/git/`): owns Git, GitHub/forge transport, review-guide storage & in-flight run registry, linked-PR storage, exact-head merge readiness, and bottom-up stack merges.
  - Local Host (`packages/services/src/pull-request-watch/`): owns PR watch storage, leases, polling, and follow-up admission.
  - Main (`packages/desktop/src/main/mcpBridge/`): owns the Unix socket listener, token authentication, pending confirmation limits (`McpBridgePendingLimit`), and mandatory native confirmation sheets. Main holds no PR, watch, or review-guide state.
  - CLI (`apps/orvlet-cli/packages/cli/src/mcp-serve/`): stateless stdio MCP adapter; never opens storage, never runs Git/GitHub CLI directly, never approves writes.
- **Workspace identity**: Every workspace lookup uses `workspaceIdentity?.trim() || workspacePath`. Remote workspaces are never matched by bare filesystem path, and local-only operations (PR watches, review guides, GitHub CLI) refuse remote workspaces explicitly.

## Tool Catalog (18 Tools)

Every tool accepts optional `workspace` (exact key from `list_workspaces`) and optional `task_id` / `threadId` (normalized to `taskId`). When `workspace` is omitted and `taskId` is provided, the target workspace is resolved from that task. When both are omitted and the MCP server was launched with `--workspace` / `--task-id` (or `ORVLET_MCP_WORKSPACE` / `ORVLET_MCP_TASK_ID`), those defaults apply.

### Read & List Tools (Read-Only, No Confirmation Sheet)

1. **`pull_request_read`**
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `number?` (positive int; defaults to the current branch's open PR), `repository?`, `sections?` (array of `"summary" | "checks" | "conversation" | "diff"`), `includeResolved?` (boolean, default `false`), `cursor?` (opaque base64url string).
   - Default behavior (when `sections` is omitted): returns compact PR summary (`host`, `repository`, `number`, `url`, `title`, `state`, `isDraft`, `author`, `headBranch`, `baseBranch`, `headSha`, `mergeability`, `mergeStateStatus`, `reviewDecision`, `unresolvedThreads`, `unresolvedThreadsTruncated?`) plus compact check counts (`checks: { passed, pending, failed: string[], incomplete? }`), omitting large body, check run details, conversation, and diff.
   - Section expansion:
     - `"summary"`: includes `body` (bounded to `32_000` chars with `bodyTruncated`).
     - `"checks"`: includes detailed `checkRuns` (up to `100` entries).
     - `"conversation"`: includes paginated `reviewThreads` (unresolved only unless `includeResolved: true`) and conversation `comments`, bounded to `32_000` serialized characters per page with `truncated` and `nextCursor`.
     - `"diff"`: includes paginated unified `patch`, bounded to `32_000` characters per page with `truncated` and `nextCursor`.
   - Cursor rules: passing `cursor` continues the exact section and `includeResolved` setting encoded in that cursor. Malformed or foreign cursors are rejected with an explicit invalid-cursor error.

2. **`pull_request_list`**
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `state?` (`"open" | "closed" | "merged" | "all"`, default `"open"`), `involvement?` (`"all" | "authored" | "reviewing"`, default `"all"`), `query?` (max `200` chars), `limit?` (integer `1..100`, default `30`), `cursor?`.
   - Returns `{ pullRequests, truncated, nextCursor }`, recently updated first.

### Mutating PR & Review Tools (Mandatory Approval Gate in Main)

3. **`pull_request_create`**
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `title` (1..256 chars), `body` (0..32_000 chars), `base?` (optional base branch; defaults to repository default branch), `draft?` (boolean, default `false`).
   - Behavior: after user confirmation, if the current branch already has an open PR, returns it with `created: false` and links it to `taskId` if provided; otherwise pushes unpushed local commits (`IGitService.push`), creates the PR (`IGitService.createPullRequest`), and links it to `taskId` when present (`created: true`).

4. **`pull_request_update`**
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `number?`, `repository?`, `title?`, `body?`, `ready?` (boolean: `true` marks ready for review, `false` converts to draft), `state?` (`"open" | "closed"`), `addLabels?` (1..25 names), `removeLabels?` (1..25 names), `requestReviewers?` (1..15 logins or `org/team`).
   - Rejects empty no-op calls before showing a confirmation sheet.

5. **`pull_request_respond`**
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `number?`, `repository?`, `reviewThreadId?`, `body?` (1..32_000 chars), `resolved?` (boolean).
   - Rules:
     - Must provide `body` or (`reviewThreadId` + `resolved`).
     - `resolved` without `reviewThreadId` is rejected.
     - Without `reviewThreadId`: posts a plain PR conversation comment.
     - With `reviewThreadId`: posts a reply when `body` is set, then sets thread resolution when `resolved` is set. If replying succeeds and setting resolution fails, returns an explicit error stating the reply was posted so the caller does not double-post on retry.

6. **`pull_request_review`**
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `number?`, `repository?`, `verdict` (`"comment" | "approve" | "request-changes"`), `body?` (0..32_000 chars), `comments?` (0..50 line comments `{ path, line, startLine?, side?: "new" | "old", body }`).
   - Maps `verdict` to `COMMENT` / `APPROVE` / `REQUEST_CHANGES`, maps `side` (`"new"` -> `"RIGHT"`, `"old"` -> `"LEFT"`), pins to live `headSha`, validates every line comment against the PR diff in `githubService.submitReview`, and submits once (no retry).

7. **`pull_request_merge`**
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `number?`, `repository?`, `expectedHeadSha` (required hex commit SHA, 7..64 chars), `method?` (`"merge" | "squash" | "rebase"`), `auto?` (boolean), `stack?` (boolean).
   - **Combined flag refusal**: `stack: true` combined with `auto: true` is unconditionally refused at both schema validation and execution (`"A stack merge cannot be combined with auto-merge."`).
   - **`expectedHeadSha` safety**:
     - Must be lowercase/uppercase hexadecimal of length `7..64`. Anything shorter than 7 hex characters or non-hex is refused.
     - Re-reads the live PR head SHA from the forge (never stale cache).
     - Matches exact full SHA (`expected === live`) OR unambiguous abbreviated prefix (`live.startsWith(expected)`).
     - When `stack: true`, also checks ambiguity against every other layer's head SHA and base SHA in the stack; an abbreviated prefix matching more than one distinct SHA is refused as ambiguous.
     - Any mismatch refuses immediately with both expected and live SHAs, making zero mutations.
     - Always forwards the **resolved full live head SHA** to the underlying forge merge call (`--match-head-commit=<fullSha>` / `PUT /pulls/<n>/merge { sha: fullSha }`).
   - **Standard merge (`!auto && !stack`)**: calls `mergeConfirmedPullRequest` (exact-head readiness + merge).
   - **Auto-merge (`auto: true`)**: calls `enablePullRequestAutoMerge` pinned to the resolved full `headSha` and returns `{ ..., state: "open", autoMergeEnabled: true }`.
   - **Stack merge (`stack: true`)**: resolves the open GitHub PR stack containing the target PR (chain of open PRs in the repository where each layer's `baseRefName` equals the previous layer's `headRefName`), pins the target PR against `expectedHeadSha` and every open lower layer against its live `headSha`, and invokes Orvlet's `mergePullRequestStack` (`packages/services/src/git/pullRequestStackMerge.ts`) to merge bottom-up and retarget/rebase upper layers. Refuses if the target PR is not part of a mergeable open stack.

### CI Tools

8. **`ci_logs`** (Read-Only, No Confirmation Sheet)
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `number?`, `repository?`, `check?` (optional named check filter), `tailLines?` (integer `1..2000`, default `200`).
   - Behavior: reads checks for the PR; selects the named check (case-insensitive exact or workflow/name match) or all failing checks (up to `5` checks / distinct GitHub Actions runs). Fetches failed-run logs via `githubService.getFailedRunLog`, strips ANSI escape codes (`stripAnsi`), redacts GitHub tokens (`redactGitHubSecrets`), slices to the last `tailLines` lines AND caps total serialized log output at `64_000` characters (`truncated: true` when clipped). Never fabricates logs when unavailable (returns `log: null` with `detail`).

9. **`ci_rerun`** (Mandatory Approval Gate in Main)
   - Parameters: `workspace?`, `task_id?` / `threadId?`, `number?`, `repository?`, `check?` (optional named check filter).
   - Behavior: after user confirmation, identifies failing checks (or the named check), maps each to its GitHub Actions workflow run id, and calls `rerunWorkflowRun` (`gh run rerun <runId> --failed` or REST `/actions/runs/<runId>/rerun-failed-jobs`, or full run rerun for a specific non-failing named check). Deduplicates by workflow run id and returns per-check `{ name, rerun, detail }`.

### Review Guide Tools

10. **`write_pull_request_guides`**
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `pullRequests` (array of `1..20` targets, each `{ url?, repository?, number?, host? }`), `instructions?` (optional, max `4_000` chars).
    - Behavior: local analysis only (writes to `<dataRoot>/review-guides/v1/`; detached temp checkout with `core.hooksPath=/dev/null`; posts nothing to GitHub). Resolves each target (up to 20 PRs) and invokes `ReviewGuideService.startReviewGuideRuns`:
      - Reads live `headSha` for each PR.
      - **Same-head in-flight join**: if a generation run is already `"running"` for the same `(workspaceKey, repository, number)` AND the same `headSha`, joins that run without spawning a duplicate and reports `outcome: "running"`.
      - Otherwise registers a `"running"` run entry for that `headSha`, kicks off background serialized generation in `reviewGuide.ts`, and returns `outcome: "started"` once started.
      - Per-PR errors return `outcome: "failed"` with `detail` without aborting the rest of the batch.
    - Existing `app_start_review_guides` and `ReviewGuideService.startReviewGuides` keep their existing 10-PR synchronous contract unchanged.

11. **`read_pull_request_guide`** (Read-Only)
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `url?`, `repository?`, `number?`, `host?`.
    - Behavior: reads stored guide (`guide | null`), current/last run state (`run: { runId, headSha, status: "running" | "failed", startedAt, finishedAt?, error? } | null`), `currentHeadSha`, `stale` (`guide !== null && currentHeadSha !== null && guide.headSha !== currentHeadSha`), and `staleIds`. Never starts a generation run.

### Thread PR Links & Watch Tools

12. **`link_pull_request`**
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `url?`, `repository?`, `number?`, `host?`.
    - Links the PR to the task via `IGitService.linkPullRequest` (`linkedPullRequests.ts`). Idempotent: returns `{ host, repository, number, url, alreadyLinked: true }` if already linked, `alreadyLinked: false` when newly added.

13. **`link_pull_requests`**
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `urls` (array of `1..20` strings).
    - Parses each URL; non-PR URLs are returned in `invalidUrls`; valid PR URLs are deduplicated and linked to the task. Returns `{ linked, alreadyLinked, linkedCount, invalidUrls? }` grouped by repository.

14. **`unlink_pull_request`**
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `url?`, `repository?`, `number?`, `host?`.
    - Removes the link from the task via `IGitService.unlinkPullRequest`. Idempotent: returns `{ host, repository, number, wasLinked: false }` when not linked.

15. **`unlink_pull_requests`**
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `states` (non-empty array of `"open" | "closed" | "merged"`).
    - Unlinks every PR on the task whose last known state matches `states` (`settled` links match via `endedAs`: `"merged"` or `"closed"`). Links without a matching state remain linked. Returns `{ unlinked, unlinkedCount, remaining }`.

16. **`list_thread_pull_requests`** (Read-Only)
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `states?` (optional filter of `"open" | "closed" | "merged"`), `cursor?`.
    - Reads the task's linked PRs (`IGitService.listLinkedPullRequests`) and current watch (`IPullRequestWatchService.getWatch`), groups stacks via `groupLinkedPullRequests` (bottom-to-top order, lowest layer first), and returns `{ pullRequests, chains, nextCursor }`. Each `pullRequests` entry includes `watching: boolean` and `stack: { kind: "derived", position, size } | null`.

17. **`watch_pull_request`** (Subagent-Refused + Mandatory Approval Gate in Main)
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `url?`, `repository?`, `number?`, `host?`, `until?` (`"checks" | "merged"`).
    - **Subagent refusal (fail-closed, defense in depth)**:
      - If the MCP server was invoked in subagent context (`--subagent`, `ORVLET_MCP_IS_SUBAGENT=1`, or `callerRole: "subagent"`), OR if the target task in Orvlet is a delegated child/subagent task (`parentTaskId` set), the call is **immediately refused** before any confirmation sheet is shown: `"Subagents cannot watch pull requests. The parent task owns the pull request: finish your task and report back instead."`
      - When running in subagent mode (`isSubagent: true`), `watch_pull_request` and `unwatch_pull_request` are also omitted from `tools/list`.
    - **Ended PR handling**: if the target PR is already `"merged"` or `"closed"`, registers no watch and returns `{ ..., watching: false, wasWatching, state, next }`.
    - **Approval gate**: for non-subagent callers, Main shows a native confirmation sheet naming the task, PR, and watch behavior before calling `IPullRequestWatchService.setWatch` (with `autoMerge.enabled: false`—Orvlet never silently enables auto-merge from a watch!). Also links the PR to the task if not yet linked.

18. **`unwatch_pull_request`** (Subagent-Refused)
    - Parameters: `workspace?`, `task_id?` / `threadId?`, `url?`, `repository?`, `number?`, `host?`.
    - Refuses subagent callers identically to `watch_pull_request`.
    - For non-subagent callers, removes the task's watch via `IPullRequestWatchService.removeWatch` when it matches the target PR, keeping the PR linked. Returns `{ ..., watching: false, wasWatching }`.

## Mandatory Tool-Approval Confirmation Gates

The following bridge methods MUST show a native confirmation sheet in Main (`confirmPrCi` via `confirmOnce` inside `McpBridgePendingLimit`) before relaying to any window:

| Bridge Method | MCP Tool | Sheet Details Shown |
| --- | --- | --- |
| `pr.create` | `pull_request_create` | Client name, project, base branch, title, draft status, note that unpushed branch commits will be pushed |
| `pr.update` | `pull_request_update` | Client name, project, PR number (or current branch PR), exact fields being modified (title/body/labels/reviewers/ready/state) |
| `pr.respond` | `pull_request_respond` | Client name, project, PR number, thread id or PR comment, reply preview (truncated to 600 chars), resolve/reopen state |
| `pr.review` | `pull_request_review` | Client name, project, PR number, verdict (`approve` / `request-changes` / `comment`), body preview, inline comment count |
| `pr.merge` | `pull_request_merge` | Client name, project, PR number, exact `expectedHeadSha`, merge method, `auto` / `stack` mode warning |
| `ci.rerun` | `ci_rerun` | Client name, project, PR number, named check or "all failing checks" |
| `pr.watch` | `watch_pull_request` | Client name, task/project, PR target, note that watching polls GitHub and can send automated follow-up turns |

Invariants:
- Default/cancel button is always the refusal button (`Don't …`); only clicking the explicit confirmation button approves.
- Declining or letting the 50 s confirmation timeout expire returns `refused` and **never** relays to the window.
- If `confirmPrCi` is absent on `McpBridgeControllerDeps`, all approval-gated methods fail closed with `unavailable` and **never** relay to the window.
- Confirmations share `McpBridgePendingLimit` (at most 1 pending per connection, 3 total) so an MCP client cannot stack confirmation dialogs.
- Read-only methods (`pr.read`, `pr.list`, `ci.logs`, `pr.guides.read`, `pr.links.list`) and local/non-destructive bookkeeping (`pr.guides.write`, `pr.link`, `pr.linkBatch`, `pr.unlink`, `pr.unlinkByState`, `pr.unwatch`) do not trigger remote forge writes or autonomous runs and do not require confirmation sheets.

## Failure Semantics & Privacy

- All bridge inputs and outputs are strictly validated with Zod schemas in `@orvlet/shared/mcp-bridge`.
- Forge and GitHub CLI errors preserve Orvlet's structured error codes (`auth`, `rate-limited`, `not-found`, `head-moved`, `gh-not-installed`, `no-remote`, `failed`) and pass through `redactGitHubSecrets`.
- No bridge token, GitHub token, or credential header ever appears in logs, error messages, confirmation sheets, or tool results.
- Zero retries on mutating calls; zero silent fallback to weaker permission modes.

## Verification

- Pure contract & safety tests (`packages/shared/test/prCiMcp.test.ts`): `expectedHeadSha` exact/abbreviated/ambiguous/moved-head matching, `stack: true` + `auto: true` refusal, paginated `pull_request_read` conversation/diff cursor encoding/decoding & bounds, CI log tail line & char bounds, stack merge plan resolution.
- Local Host service behavior tests (`packages/services/test/prCiMcpService.test.ts`): all 18 operations wired against real `mergePullRequestStack`, `createReviewGuideService`, `createLinkedPullRequestService`, `createPullRequestWatchService`, and scripted `GitHubService` / `IGitService` ports, including same-head review-guide in-flight join, stale guide detection, auto-push on `pull_request_create`, bottom-up stack merge, and subagent watch refusal.
- End-to-end MCP server + Main bridge controller tests (`tests/mcp-bridge-pr-ci.test.ts`): `orvlet mcp serve` over stdio + real Unix socket `McpBridgeController` covering schema validation for all 18 tools, mandatory approval gating (approved, declined, missing confirmer), read-only bypass, and subagent `watch_pull_request` / `unwatch_pull_request` refusal at both MCP and Main layers.
- Repository gates: `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`.
- Unrun in headless test environment: live Electron UI dialogs, live GitHub API / `gh` CLI network calls, and live LLM review-guide generation.
