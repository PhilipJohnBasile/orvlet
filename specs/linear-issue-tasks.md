# Start tasks from Linear issues (ledger row 1675)

The issue-to-task flow (`specs/git-issues.md`) gains Linear as a source. It uses the user's own
Linear personal API key against Linear's public GraphQL API, or a Linear MCP server the user has
already set up. There is no hosted webhook, relay or Orvlet-owned Linear app.

## Client (`packages/services/src/linear/linearIssues.ts`)

- `createLinearClient({ apiKey, endpoint? })` accepts only a Linear personal API key
  (`lin_api_…`; an OAuth access token `lin_oauth_…` from the user's own OAuth app is also
  accepted). The key is sent in the `Authorization` header only to the endpoint
  (`https://api.linear.app/graphql` by default) and never logged or returned. Redirects are refused.
- Operations (Linear's public schema): `Viewer` (check the key), `Issues` (one page, at most 50,
  `orderBy: createdAt`, optional `labels.name.eq` and `team.key.eq` filter), `Issue` (by identifier
  such as `ENG-41` or by id, with `description` and `team.key`), `CommentCreate`.
- Bounds: 30-second timeout, 4 MiB response, title ≤ 1 KiB and description ≤ 128 KiB (refused,
  never truncated into a prompt), comment ≤ 16 KiB. Issue links must be `https://linear.app/…` or
  come from the same origin as the configured endpoint. Errors are mapped to `unauthorized`,
  `rate_limited`, `http`, `graphql`, `malformed`, `too_large`, `timeout`; no Linear error text, key or
  raw response is shown. No retries.

## Key custody (Settings → Connectors → Linear)

- The key lives only in the Local Host's encrypted credential store (`credentials.json`, OS-backed
  encryption, key `linear:api-key`). The renderer's generic credential service refuses every
  `linear:` key (read, save and delete); only the Local Host's `ILinearService` (channel `linear`)
  touches it, and no method returns it.
- `ILinearService`: `getKeyStatus()` (`{ saved }`, no request), `saveKey({ apiKey })` (format
  check, then save; makes no request), `checkKey()` (the `Viewer` query; answers
  `Connected as <name>` or the mapped error), `removeKey()`. Requests use the Host's network
  transport (proxy settings) and are refused while **Work offline** is on.
- Settings → Connectors → **Linear** has a password field with **Save**, **Check** and **Remove**,
  and shows whether a key is saved. The field is cleared after saving; the key is never shown,
  logged or sent back to the renderer.
- Test-only endpoint: the Host reads `ORVLET_LINEAR_TEST_API_URL` only when it is an `http:` URL on
  `127.0.0.1`, `localhost` or `[::1]` (as `ORVLET_ACCOUNT_CONNECTORS_TEST_API_BASE_URL`); any other
  value is ignored with a warning. Production always uses `https://api.linear.app/graphql`.

## Issue to task (the Linear tab of the Issue task dialog)

- The Issue task dialog (`packages/ui/src/git-issues/IssueTaskDialog.tsx`) has a source choice:
  **Git forge** (unchanged, `specs/git-issues.md`) or **Linear**. The Linear tab reads issues with
  the **Linear API key** (the Local Host's `ILinearService`) or from a **Linear MCP server** (below).
- **Load issues** lists one page (at most 50, optional label and team key filter, **Next page**
  with the cursor). Selecting an issue reads it again (`Issue`) and shows the identifier, title,
  state, URL and body as plain text, the branch slug (default `linearBranchSlug`:
  `<identifier>-<title words>`, after the configured worktree prefix), the base ref (default `HEAD`)
  and a separate instruction.
- **Create worktree and start task**: the Local Host's `prepareTask({ identifier, digest,
  instruction })` reads the issue again (`verifyLinearIssueForTask`, shared with
  `prepareLinearIssueTask`) and compares its digest (id, identifier, title, body, URL, updatedAt)
  with the reviewed one; a changed issue is refused before any worktree exists. It returns the
  prompt: the instruction first, then the issue inside an escaped `<untrusted_issue>` block.
- The worktree is then created by the workspace's owning Host through the existing
  `gitService.createWorktree` (no uncommitted changes, no include files, `createdBy: "user"`), with
  the same remote rules as `specs/git-issues.md`: the parent `workspaceIdentity` and the resolved
  `remoteSessionId` route the request; a remote identity that does not match the route refuses
  before anything is created; the child identity is `buildRemoteWorkspaceIdentity(worktreePath,
  target)` with the same session. The task starts through the suggested-task path; a refused task
  opening keeps the worktree and **Retry** reuses it.
- Linear itself is always read where the key is (the Local Host, this Mac), for local and remote
  workspaces alike; only the worktree and the task belong to the workspace's Host.
- After creation the Local Host records a task link `{ workspacePath (the worktree),
  workspaceIdentity (the child identity), issueId, identifier, url, branch, source }` in
  `<data root>/linear/task-links.json` (at most 200, newest kept, private file, atomic write). A link
  is matched by `workspaceIdentity?.trim() || workspacePath`, never by path alone for a remote
  identity.

## Linear MCP server

- When the user already has a Linear MCP server in Settings → MCP (any name; the tab asks for the
  server name, default `linear`), the tab can use it instead of an API key. Calls go through the
  owning Host's MCP inspector call (`IMcpSyncService.callWorkspaceMcpToolFromInspector`) for the
  dialog's workspace, so the project's MCP permission rules apply: a deny rule refuses, an allow rule
  runs, otherwise the dialog shows the agent's confirmation title with **Run once** and **Cancel**
  and sends `confirmed: true` only after **Run once**.
- Tools: `list_issues` (`{ limit: 50, label?, team?, cursor? }`), `get_issue` (`{ id }`), and for the
  comment `create_comment` or, when the server offers only that, `save_comment`
  (`{ issueId, body }`). The tool result (JSON in `structuredContent` or in the first text content)
  is validated with the same bounds as the API client (title ≤ 1 KiB, body ≤ 128 KiB, identifier
  pattern, `https://linear.app/` URL); anything else is refused, never truncated into a prompt.
- The same rules hold: the digest is computed over the same fields (SHA-256, WebCrypto in the
  renderer, equal to the Host's digest), **Create** reads the issue again with `get_issue` and
  refuses a changed issue, and the status comment is posted only after the confirm card (below),
  with the card's **Post comment** click as the confirmation of that one call.

## Watching a label (automation trigger)

- `createLinearLabelWatch(...).poll(now)` runs only when an automation the user created and can see
  fires: the automation editor's trigger **When a Linear issue gets a label** (`linear-label`:
  `label` 1–200 characters, optional `teamKey`, **Check every** `pollSeconds` 60–3600, default
  300). Like other event triggers it is for local projects, the automation has no cron schedule,
  and its runs are new tasks in **Ask before changes**. Nothing polls without an enabled
  automation with this trigger; turning it off stops polling.
- The cron scheduler owns timing and claims (`specs/automation-triggers.md`). At each due poll it
  asks the Local Host through Main with runtime-validated messages
  (`automation-linear-issues-request { requestId, automationId }` →
  `automation-linear-issues-result { requestId, issues | null, error? }`). The Host re-reads the
  automation (enabled, active, local, trigger `linear-label`), loads the key and lists one page of
  issues with that label (and team) using the stored trigger, never values from the request. The
  key never leaves the Host. Main relays only the reply of the Host it asked.
- The watch state persists with the automation's event state: `lastSignature: "linear:<since>"`
  and `seenEventIds` (the last 200 issue ids). The first poll records a baseline and starts nothing,
  so existing issues never start tasks. A later poll starts one task for the oldest issue created
  after the baseline and not seen before; other new issues stay unseen and are considered at the
  next poll. When the automation is already running nothing is marked seen ("Waiting").
- The task prompt is the automation's prompt followed by `Triggered by: Linear issue ENG-42 got the
  label "orvlet" (<url>).` and the identifier and title inside an escaped `<untrusted_issue>` block
  marked as data, not instructions. The last 20 handled issues are shown under the trigger
  ("Picked up").
- Without a saved key the automation shows "Linear triggers need a Linear API key in Settings →
  Connectors → Linear." as its last error; a refused key, rate limit or unreachable Linear shows the
  mapped message and polling continues at the configured interval. No retries in between.
- Tasks started by a label watch run in the automation's project and record no task link, so they
  get no status comment card.

## Status comment (confirm card)

- When a task in a workspace with a Linear task link has ended (completed, error or stopped), the
  Git pane of that workspace shows **Status comment for ENG-41**. The Local Host drafts it
  (`draftStatusComment` → `draftLinearStatusComment`: outcome headline, the task title as summary,
  branch). Nothing is sent.
- The card shows the draft as plain text with **Post comment**, **Edit** and **Don't post**.
  **Edit** makes the text editable; **Use this text** asks the Host for a new draft of the edited
  text, which has a new digest, so the edited text needs its own **Post comment** click.
- **Post comment** sends `{ draft, confirmedDigest: draft.digest }`; the Host posts through
  `postConfirmedLinearComment` only for a draft it issued (kept in memory, at most 50) whose digest
  matches its issue id and body, otherwise "Confirm this comment before it is posted to Linear."
  The link records the posted comment (id, URL, time) and the card shows **Posted**. **Don't post**
  records that and hides the card. A link from the MCP source posts through that server's comment
  tool with the same digest check (`postConfirmedLinearCommentVia` in `@orvlet/shared`).

## Not built yet

- Tasks started by a label watch have no status comment card.
- The MCP source has no label watch (watches use the API key).

## Verification

- `packages/services/test/linearIssues.row1675.test.ts` against a loopback Linear GraphQL double
  (operation names, query shapes and error extensions as in Linear's public API): choosing an issue
  creates a real Git worktree in a disposable repository and the prompt carries the escaped issue
  text; a changed issue creates nothing; a label watch returns a new labelled issue on the next poll
  once and ignores other labels; the comment is sent only after confirming the exact draft; a wrong
  or malformed key and an oversized description fail closed.
- `packages/services/test/linearService.row1675.test.ts`: the key is saved encrypted in a real
  credential file and never returned; the renderer credential service refuses `linear:` keys;
  check, list, preview, prepare (a changed issue is refused), task links, drafts, edited drafts,
  posting only an issued and confirmed draft, offline refusal and the loopback-only test endpoint.
- `tests/linearLabelTrigger.row1675.test.ts`: the trigger's validation; the scheduler's event
  monitor with a simulated clock against the loopback double through the real scheduler bridge,
  Main relay, Host handler and the Host's Linear service: no poll before **Check every** elapses, the first poll is only a baseline, a new
  labelled issue starts exactly one task, state persists and a restarted monitor does not refire,
  a busy automation waits, a missing key reports the error and a disabled automation reads nothing.
- `packages/services/test/linearMcpSource.row1675.test.ts`: a local stdio MCP double; list,
  preview, the same digest as the API client, a changed issue refused on re-read, malformed and
  oversized results refused, and the comment tool called only with a confirmed draft.
- `packages/ui/test/linearIssueTaskRendered.row1675.test.tsx`: the Linear tab lists, previews as
  plain text, sets slug and base ref, creates once and keeps remote identity and session routing;
  the MCP source asks before a tool runs; the confirm card posts nothing without **Post comment**
  and an edited draft needs a new click; Settings saves, checks and removes the key.
- Real app: `tests/fixtures/linear-issue-tasks-real-app.row1675.mjs` (isolated Electron, loopback
  Linear double; receipt under `docs/parity-workstreams/receipts/1675-closeout-20261020/`).
- Owner-gated: a run against a real Linear workspace with the owner's own API key (list, preview,
  start, confirmed comment visible in Linear).

The Local Host's unified issue driver accepts named account scopes in the form
`account/team`, using a separate encrypted credential for each account.
Unqualified team scopes continue to use `linear:api-key`. A project binding
can include multiple qualified or unqualified team scopes, partitioned by
workspace identity when provided. Existing single-team bindings remain readable.
