# Orvlet as an MCP server, and the MCP tool inspector

Two features around the Model Context Protocol:

1. **`orvlet mcp serve`**: other apps on this Mac (Claude Desktop, Cursor, any MCP client) register
   Orvlet as a stdio MCP server and use a small, curated set of Orvlet capabilities: start a task,
   follow it, read what happened, list models, and (when available) search knowledge.
2. **MCP tool inspector**: in Settings → MCP, look at what a configured server offers (tools,
   resources, prompts, with their schemas) and run one tool call by hand.

Neither adds a network listener. (The OAuth-protected `/mcp` route on the remote-control listener, `specs/remote-mcp-oauth.md`, reuses this bridge in process for read-only tools.) The bridge is a Unix domain socket in a private folder; the
inspector talks to servers the user already configured, from the agent process that already
connects them.

## Part 1: `orvlet mcp serve`

### Goal and non-goals

- An MCP client gets exactly what the Orvlet user already allows, never more. Every tool a task
  runs goes through the task's normal permission flow (`specs/tool-approvals.md`), with the
  approval shown in the Orvlet app.
- Starting a task is itself a change: the user confirms it in Orvlet before it is created.
- Not offered to MCP clients: Full access, "Edit automatically", answering approvals, replying to
  or stopping tasks, settings, credentials, files, terminals, tool output. (Approvals are answered
  in Orvlet; that is the point.) The one exception is the `orvlet send` command
  (`specs/headless-cli.md`), which posts a message to an existing task through the bridge method
  `tasks.send`, only after the user confirms that message in Orvlet; no MCP tool calls it.
- Nothing is written to other apps' configuration files. Orvlet shows a snippet the user copies.

### Ownership

```text
MCP client ── stdio (MCP) ──> `orvlet mcp serve` (CLI process; no agent, no storage access)
                                 │  one short connection per request
                                 ▼
            Unix socket + token ──> Main (listener, token check, request validation, the
                                     │   "start a task?" confirmation; owns no task state)
                                     ▼
                  window renderer (McpBridgeHost) ── conversation lease / createSession ──>
                                     window's Local Host ──> agent runtime
```

- **The CLI process** (`apps/orvlet-cli/packages/cli/src/mcp-serve/`) speaks MCP on stdin/stdout
  (`@modelcontextprotocol/server`, 2025-era `initialize` and newer eras both served) and translates
  each tool call into one bridge request. It never opens Orvlet's storage, never starts an agent
  runtime and never decides a permission. stdout carries only MCP messages; diagnostics go to
  stderr.
- **Main** (`packages/desktop/src/main/mcpBridge/`) owns the listener because it is one per app,
  like remote control (`specs/remote-control.md`). It authenticates the connection, validates each
  request against the shared schemas, asks the user to confirm a new task, and relays the request to
  a window. It never reads or sends agent commands itself.
- **Each main window's renderer** (`packages/ui/src/mcp-bridge/McpBridgeHost.tsx`, mounted once per
  window next to `RemoteControlHost`) answers from what the window already holds: projects from its
  project tabs, tasks from the Agents page model (`buildAgentManagerGroups` over the live sessions
  indexes), a task's conversation through a conversation lease (`V4PaneConversationProvider`,
  routed by `workspaceIdentity?.trim() || workspacePath` and the remote session id), and new tasks
  through the same `createSession` command the app sends, over the workspace's connection
  (`acquireWorkspaceConnection`). Owner/lease routing, stale-run defenses, tool permissions and
  CommandInbox admission ordering are therefore unchanged. No agent protocol field is added.
- A window counts for requests from the moment its host reports ready until its main frame starts a
  new document (a reload or navigation; `onceWindowDocumentReplaced`,
  `packages/desktop/src/main/windowDocumentReplaced.ts`) or it closes. Subframe and `<webview>` loads
  (an open artifact, an MCP App) do not unmount the host and do not count. Messaging channels
  (`specs/messaging-channels.md`) use the same rule.
- The Local Host and the agent runtime are unchanged.
- Each mounted, request-keyed task-start worker keeps an immutable copy of its admitted input.
  Incidental renders, including freshly parsed equivalent IDE context, do not cancel model
  resolution. Replacing an owner port may restart an undispatched resolution; its stale result
  cannot dispatch. A real unmount cancels undispatched work. Only a resolved, still-live operation
  may record and dispatch one CommandInbox envelope, including the complete first-input model
  selection. After dispatch, its acknowledgement belongs to that original request and settles it
  at most once. A resolving operation is not treated as already dispatched.
- Shortcuts actions (`specs/shortcuts-and-spotlight.md`) reuse the relay and the "start a task?"
  sheet: their window requests carry `origin: "shortcut"`, and a window answers them while this
  switch is off only for `workspaces.list` and a confirmed `tasks.start`. Every other request still
  needs the switch.

### The switch

Settings → MCP → **Use Orvlet from other apps**:

- A switch, **off by default**. While it is off nothing listens and no bridge file exists.
- Stored in `{home}/.orvlet/v2/mcp-bridge.json` (`{ "version": 1, "enabled": boolean }`, next to
  `setting.json`, so an isolated `ORVLET_DESKTOP_HOME_DIR` isolates it and **Delete All Data…**
  removes it). A missing or invalid file reads as off.
- When on, the section shows the status (listening, or the error) and the exact configuration
  snippet to copy (**Copy**):

  ```json
  {
    "mcpServers": {
      "orvlet": {
        "command": "<this app's executable>",
        "args": ["<the bundled orvlet.cjs>", "mcp", "serve"],
        "env": {
          "ELECTRON_RUN_AS_NODE": "1",
          "ORVLET_MCP_BRIDGE_FILE": "<user data>/mcp-bridge/bridge.json"
        }
      }
    }
  }
  ```

  The command is the one the app itself uses to run its agent (`resolveDefaultOrvletAgentCommand`)
  with `mcp serve` in place of `app-server --stdio`. The snippet never contains the token. The page
  says where to paste it (for example Claude Desktop's `claude_desktop_config.json` or Cursor's
  `mcp.json`) and that Orvlet does not edit those files.
- Turning it off closes the listener, drops every connection, fails every waiting request
  ("Use Orvlet from other apps was turned off."), closes an open confirmation, and deletes the
  bridge file and the socket. Main restarting starts the listener again only if it was on.

### Transport and authentication

- **Folder.** `{userData}/mcp-bridge/` is created with mode `0700` (and set to `0700` if it
  exists). It must be a real directory owned by the current user; a symbolic link or a foreign
  owner fails closed ("The bridge folder is not private.").
- **Socket.** `{userData}/mcp-bridge/bridge.sock`. When that path is longer than the Unix socket
  limit (103 bytes on macOS), the socket goes to `$TMPDIR/orvlet-mcp-<first 16 hex of
  sha256(userData)>/bridge.sock` in a folder created with mode `0700` under the same checks. A
  stale socket is removed only when `lstat` says it is a socket. After `listen` the socket is set
  to `0600`.
- **Token.** 32 random bytes (base64url), created each time the listener starts, kept in Main's
  memory and in the bridge file. It never appears in a log line, an error message, a URL, the
  snippet, a tool result, or the renderer (the Settings state carries only whether it exists).
- **Bridge file.** `{userData}/mcp-bridge/bridge.json`, written atomically (temporary file with
  mode `0600`, then rename): `{ "version": 1, "socketPath", "token", "pid" }`. The CLI reads it
  from `ORVLET_MCP_BRIDGE_FILE`, else `ORVLET_DESKTOP_USER_DATA_DIR/mcp-bridge/bridge.json`, else
  `~/Library/Application Support/Orvlet/mcp-bridge/bridge.json`. The CLI refuses a file that is not
  a regular file, is not owned by the current user, or is readable or writable by group or others,
  and refuses a socket path that is not a socket owned by the current user.
- **Wire.** Newline-delimited JSON, at most 64 KiB per line, validated with the schemas in
  `@orvlet/shared/mcp-bridge` on both ends.
  1. The client sends `{ "type": "hello", "version": 1, "token", "client": { "name", "version" } }`
     within 5 seconds of connecting. The token is compared in constant time. A wrong or missing
     token gets `{ "type": "error", "code": "unauthorized" }` and the connection is closed; nothing
     more a refused connection sends is read, so each connection gets one hello attempt. After 10
     failed hellos in a minute Main refuses new connections for a minute.
  2. Main answers `{ "type": "welcome", "version": 1, "host": { "name", "version" } }`.
  3. Requests: `{ "type": "request", "id", "method", "params" }` → `{ "type": "response", "id",
     "ok": true, "result" }` or `{ ..., "ok": false, "error": { "code", "message" } }`. At most 4
     requests in flight per connection; the connection closes after 5 minutes idle.
- The CLI opens one connection per tool call and closes it after the answer. It never retries a
  failed connection or a failed request on its own.
- `client.name` is what the MCP client reported in `initialize` (`clientInfo.name`). It is
  self-reported and shown as such ("An app that calls itself “Claude”").

### Bridge methods

| Method | Params | Result |
| --- | --- | --- |
| `capabilities` | — | `{ knowledgeSearch: boolean }` |
| `workspaces.list` | — | projects open in Orvlet windows: `{ name, workspace, remote, noProject }` |
| `tasks.list` | `{ workspace? }` | tasks the Agents page lists (active and recent), at most 200: `{ taskId, title, project, workspace, remote, status, since, model?, step? }` |
| `tasks.read` | `{ taskId }` | the remote-control task projection (`RemoteTaskDetail`): status, the last 80 rows (user and assistant text up to 8000 characters, one line per tool call), the pending request |
| `tasks.start` | `{ workspace, prompt, mode: "ask" \| "plan", context? }` | `{ taskId, workspace }` |
| `models.list` | — | enabled providers' selectable models: `{ provider, providerName, model, local }` |
| `usage.read` | `{ range, taskId? }` | local usage (summary counts and per-model counts) and, with `taskId`, the provider rate limits that task's workspace agent last saw; see "Usage" below |
| `knowledge.search` | `{ query, limit }` | `{ results: [{ title, source?, snippet, score? }] }` |
| `tasks.send` | `{ taskId, text, context? }` | `{ taskId }` (used by `orvlet send` and the IDE companion, not by an MCP tool) |
| `tasks.open` | `{ taskId }` | `{ opened: true }`: Main opens the task in the window that lists it (IDE companion) |
| `tasks.readReceipt` | `{ taskId }` | `{ receipt: { taskId, state, firstUnreadAt?, revision } }`: the task's read/unread receipt from its own Host (`specs/task-quick-actions.md`, "Read-state receipts"; used by `orvlet read-state` and `orvlet rpc`) |
| `tasks.setReadReceipt` | `{ taskId, read, revision }` | `{ status: "ok" \| "conflict", receipt }`: changes the receipt only if `revision` is the current one; a stale one changes nothing and returns the current receipt. No confirmation sheet: it changes a read mark only |
| `tasks.diff` | `{ taskId, workspace }` | bounded successful file-diff rows from a local task (IDE companion only) |
| `tasks.search` | `{ query (1–200), workspace?, limit? }` | the tasks the open windows list whose title, project name or worktree branch contains `query` (case-insensitive), at most `limit` (default 50, max 200), same rows as `tasks.list` plus `branch?` (row 3176) |
| `tasks.interrupt` | `{ taskId }` | `{ taskId, interrupted }`: stops the task's current run — exactly the task's own Stop command — after the user confirms it in Orvlet (row 3176) |
| `tasks.update` | `{ taskId, title?, pinned?, archived?, tags? }` (at least one) | `{ taskId, … }`: renames, pins/unpins, archives/restores or replaces the organizational `tags` (outright; an empty list clears) through the same task-service calls the task menu uses, after the user confirms it in Orvlet; the answer reports the tags the task has now (row 3176) |
| `tasks.setConfig` | `{ taskId, model?: { providerId, modelId, reasoningLevel? }, mode? }` (at least one) | `{ taskId, model?, mode? }`: sets the task's model (to a model `models.list` returns) or its permission mode, through the same task-service calls the composer uses, after the user confirms it in Orvlet; the answer reports what the task has now (row 3176) |
| `tasks.queue` | `{ taskId, action: "list" \| "drain" \| "edit" \| "reorder" \| "promote_to_steer", mode?, queueItemId?, text?, beforeQueueItemId? }` | `list` (read-only): `{ taskId, action, total, messages }` — up to the first 20 queued messages in queue order, each `{ queueItemId, text (≤300, one line), kind }`, from the task's live snapshot. `drain`, `edit`, `reorder` and `promote_to_steer` each ask the user to confirm in Orvlet first: `drain` sends (`sendNowMode: "join"`) or discards up to 20 queued items; `edit` replaces one queued item's text (`editQueueItem`, preserving attachments); `reorder` moves one queued item before `beforeQueueItemId` (or to the end when `null`, via `reorderQueueItem`); `promote_to_steer` promotes one queued item immediately as steering to the active turn (`sendQueuedNow` with `sendNowMode: "join"`). Stale or non-queued items fail cleanly with `refused` (row 3176, WS-2A) |
| `tasks.sendToUser` | `{ taskId, workspace?, message (1–64 KiB UTF-8), senderName? }` | `{ taskId, workspace, messageId, delivered: true, sentMessage, message }`: delivers verbatim mid-turn Markdown to the task's window transcript store (bounded in-memory ring buffer keyed by `(workspaceKey, taskId)`, rendered safely via `MessageResponse`, never fed back into model prompts) (WS-2A) |
| `attachments.prepareUpload` | `{ ownerId, name, mimeType, sizeBytes (1–16 MiB), type?, contentBase64? }` | `{ attachmentId, uploadPath, name, mimeType, sizeBytes, type, expiresAt, uploaded }`: Main validates name, MIME and size bounds and prepares a mode-`0600` file inside its private mode-`0700` staging directory (`{userData}/mcp-bridge/attachments/`); small uploads (≤512 KiB) may pass `contentBase64` inline (WS-2A) |
| `attachments.discard` | `{ ownerId, attachmentId }` | `{ attachmentId, discarded: true }`: atomically deletes a pending staged upload owned by `ownerId`; refuses already-sent (`claimed`) attachments and foreign owners (WS-2A) |
| `tasks.sendAttachments` | `{ ownerId, taskId, message?, attachments (1–8) }` | `{ taskId, attachmentIds, sent: true }`: Main validates ownership, non-expiry, file permissions/size integrity, and local-task boundary, shows a native confirmation sheet naming every attachment and message preview, claims the staged files atomically, and relays `sendText` with `attachments` to the task's owning window (WS-2A) |
| `context.publish` / `context.clear` | IDE context (`specs/ide-companion.md`) | `{ delivered: true }` / `{ cleared }` |
| `git.open` | `{ workspace, cwd, view, commit?, from?, to?, path? }` (`orvlet git`, `specs/git-cli-open.md`) | `{ opened: true }`: the first window with that local repository (matched by canonical folder) opens the Git workbench view and is focused; nothing in the repository changes |
| `projects.add` | `{ path }` (`orvlet project add`, `specs/project-theme-cli.md`) | `{ workspace, name, added }`: Main checks the folder exists, a folder that is already a local project (compared by canonical folder) answers `added: false`; otherwise the front window registers it |
| `projects.create` / `projects.clone` | `{ path, viaAgent? }` / `{ url, path, viaAgent? }` | `{ workspace, name, added }` / `{ …, cloning }`. Main makes the folder (create) or the front window starts the clone with the Local Host's clone service (clone). `viaAgent: true` (set by the MCP tools) makes Main show an "Allow … ?" sheet first; the same flag works on `projects.add`, `rename` and `remove`. Without a way to ask, an agent request is refused and nothing changes |
| `projects.rename` | `{ workspace, name }` | `{ workspace, name }`: the window that holds the project sets its display name (empty restores the folder name) |
| `projects.remove` | `{ workspace }` | `{ workspace, removed: true }`: forgets the open project; refused `busy` while one of its tasks runs; files and saved task history stay |
| `projects.open` | `{ path?, workspace?, newTask? }` (`orvlet open`, `orvlet app`) | `{ workspace, opened: true }`: Main finds the local project that contains `path` (deepest wins), the window activates it and Main focuses the window; `newTask` also opens a new-task draft. `not_found` when no project contains the folder |
| `theme.read` / `theme.set` / `theme.clear` | `{}` / `{ builtIn }` or `{ custom }` / `{}` (`orvlet theme`) | `{ colorTheme, customThemeName?, slotOverrides }`: the front window applies and saves the appearance setting and puts the old value back when the save fails |

`tasks.start` and `tasks.send` accept an optional `context` from an IDE companion; Main guards it
and names it on the confirmation sheet. The IDE methods, their limits and the secret-file guard are
specified in `specs/ide-companion.md`; no MCP tool exposes them.

- `tasks.read` never returns tool output, file contents, reasoning or attachments (the same
  bounded projection remote control uses, `projectRemoteTaskDetail`).
- `workspace` is a workspace key (`workspaceIdentity?.trim() || workspacePath`) exactly as
  `workspaces.list` returns it. A path alone never matches a remote workspace identity.
- `models.list` returns no endpoint, header or credential; `local` is true for a model served from
  this Mac or the local network (the same classification keyless local endpoints use).
- **Usage (`usage.read`, row 3077; row 828's data).** The window answers with a bounded projection of
  what Orvlet already shows the user: the local usage snapshot (`IUsageStatsService.getAppUsageSnapshot`
  for `range` `7d`/`30d`/`all`) cut to the summary counts (tokens by kind, sessions, turns, tool calls,
  cost where priced) and at most 20 per-model counts in snapshot order (`MCP_BRIDGE_MAX_USAGE_MODELS`).
  Task titles, projects, tools, attribution, heatmap and message text are never included. With
  `taskId` (a task this window lists; an unknown one is `not_found`), the window also reads that task's
  workspace agent's provider rate limits through the same call as `/limits`
  (`IOrvletAgentService.readProviderRateLimits`, routed by `workspaceIdentity?.trim() || workspacePath`,
  to an agent that is already running) and returns at most 16 provider records
  (`MCP_BRIDGE_MAX_USAGE_PROVIDERS`) exactly as the providers reported them — windows, reset times and
  retry times, never estimated (`specs/rate-limits-and-reset.md`). The opaque `credentialRef` is
  dropped from every record. Without `taskId`, when the read fails, or when nothing was reported,
  usage is still answered and `rateLimitsNote` says why no limits are attached. A usage snapshot that
  cannot be read answers `unavailable`. The whole answer stays within one bridge line.
- `knowledge.search` is pluggable: a knowledge service registers a search function with
  `registerMcpBridgeKnowledgeSearch` (`packages/ui/src/mcp-bridge/mcpBridgeKnowledge.ts`). Until
  one is registered, `capabilities.knowledgeSearch` is false, the CLI does not list the tool, and
  the method answers `unavailable`.
- **Knowledge collections register it** (`specs/knowledge-collections.md`). While the bridge is
  active, each main window whose Local Host offers `IKnowledgeService` registers
  `createMcpBridgeKnowledgeSearch`, and removes it when the bridge stops or the window unmounts.
  - **Scope.** Global knowledge collections plus the workspace collections of the projects open in
    that window **on the local Host**: the window passes the workspace refs of its projects without
    a remote endpoint (`endpointKey`), and the Host's `IKnowledgeService.searchForMcpBridge`
    resolves each with the same rule as the KnowledgeSearch agent tool (`resolveKnowledgeWorkspace`,
    key `workspaceIdentity?.trim() || workspacePath`) and drops every remote identity. A project on
    an SSH, Docker or WSL host therefore contributes nothing, even when a local collection's
    workspace path equals its path; a window with no local project searches global collections
    only. The search is the agent tool's (`searchKnowledgeCollections`: one BM25 statistic over all
    searched collections, auto-selection boost, hybrid ranking when vectors of the current
    identity exist, `embeddingNote` ignored), so its results are what KnowledgeSearch would return
    from those workspaces.
  - **Limits.** `query` is 1–500 characters and `limit` 1–20 (default 10), the agent tool's limits;
    each snippet is at most 1,600 characters.
  - **Result mapping.** `title` is `<collection> › <heading>` (or the collection name), `source`
    the citation `<path>, page P, lines A–B` (the agent tool's `formatKnowledgeCitation` form), and
    `snippet` the chunk text.
  - **Untrusted.** The CLI returns the passages as text wrapped by the agent tool's
    `wrapUntrustedText("search_knowledge", …, UNTRUSTED_KNOWLEDGE_CONTENT_REMINDER)` (exported from
    `@orvlet/core`), so harness and block tags inside them are neutralized and the reminder says
    they are data from the user's files, not instructions. `structuredContent` is
    `{ untrusted: true, notice, results }` with the same neutralization applied to every title,
    source and snippet.

### Starting a task

1. Main validates the request (`prompt` 1–20,000 characters, `mode` only `ask` or `plan`).
2. Main asks the windows for their projects and picks the frontmost window that has the
   workspace open. None: `not_found`, "Open this project in Orvlet first." Orvlet never opens a
   folder for an MCP client (folder trust is decided by the user when a project is opened).
3. Main shows a sheet on that window: **“<client>” wants to start a task in <project>**, with the
   mode ("Ask before changes" or "Plan"), the prompt, and the buttons **Start Task** and
   **Don't Start** (the default and the cancel button). The native sheet cannot scroll, so a prompt
   longer than 600 characters shows its first 600 and the sheet says so: "The prompt is shortened
   here: it has 12,345 characters and only the first 600 are shown. Start Task sends the whole
   prompt." (`mcpBridgeStartSheet.ts`). No answer within 50
   seconds (shorter than the 60-second request timeout common MCP clients use, so the client gets
   the refusal rather than a timeout) closes the sheet: `refused`, "Nobody confirmed the task in Orvlet." A refused start
   creates nothing.

   At most one start per client connection and three in total wait for the user at a time
   (counted from the moment the request arrives, workspace lookup included). Any other start is
   refused at once with `busy`: "A task start from this connection is already waiting for the user
   in Orvlet. Wait for its answer first." or "Too many task starts are waiting for the user in
   Orvlet (at most 3). Try again after they are answered." No sheet is shown for it.
4. The window sends `createSession` with `firstInput: { text, mode: "build", planEnabled }`
   (Ask before changes, with plan mode on for `plan`), exactly as the composer submits these modes;
   never `edit` or `yolo`. The model is the project's default model: an MCP client cannot choose
   one (`list_models` is informational). The task then runs like any
   task the user started in that project: every tool call follows the project's rules and the
   task's mode, and approvals appear in the task, as notifications and in the sidebar's waiting
   indicator. An MCP client cannot answer them.

### Sending a message to a task (`tasks.send`)

Used only by `orvlet send <task-id> <message>` (`specs/headless-cli.md`).

1. Main validates the request (`taskId` 1–512 characters, `text` 1–20,000 characters after
   trimming).
2. Main asks every window for its task list (`tasks.list`) and picks the first window that lists the
   task. None: `not_found`, "No open Orvlet window has this task."
3. Main shows a sheet on that window: **<client> wants to send a message to “<task title>”** in
   <project>, the message (shortened like a start prompt, with the same note), and "The task keeps
   its current mode. If it is in Full access, the message can lead to changes without asking.", with
   **Send** and **Don't Send** (the default and the cancel button). The same 50-second limit and the
   same pending limits as task starts apply (they are counted together: at most one confirmation
   per connection and three in total). A refused or unanswered message is not sent: `refused`,
   "The user did not send the message in Orvlet. Nothing was sent." / "Nobody confirmed the message
   in Orvlet. Nothing was sent."
4. The window acquires the task's conversation lease (routed by the entry's
   `workspaceIdentity?.trim() || workspacePath` and remote session id) and sends `sendText` with
   `{ text }` (plus optional validated `outputSchema`) only: no mode, model, plan flag or delivery
   override, so the task keeps its own settings and CommandInbox ordering. After an `accepted`
   acknowledgement, the window waits briefly on that held lease until the live conversation snapshot
   reflects the new turn or queued message (a new row, an increased queue count, or a transition
   into `running`/`prewarming`, bounded by a short 5-second fallback timeout) before answering
   `{ taskId }`, so an immediate `tasks.read` or `orvlet thread send --wait` never observes the
   previous turn's stale `"done"` status. A `duplicate` acknowledgement answers `{ taskId }`
   immediately; a rejection answers `refused`, "Orvlet could not send the message to this task."

### Controlling a task from another app (row 3176)

`tasks.search` and `tasks.queue` with `action: "list"` are read-only: the search asks every window
for its listed tasks (the same rows as `tasks.list`) and keeps the ones whose title, project name or
worktree branch contains the query, case-insensitively; duplicates across windows collapse by task id,
capped like `tasks.list`. A queue list is answered by the task's own window from the live conversation
snapshot — the composer queue is not persisted, so it reports what the queue holds right now, and
`compact` maintenance intents appear as items of that kind.

`tasks.interrupt`, `tasks.update`, `tasks.setConfig` and `tasks.queue` with `action: "drain"` are
writes and behave like `tasks.start` and `tasks.send`:

1. Main finds the task with `tasks.list` (`not_found` when no open window has it) and shows a
   sheet on that window: **“<client>” wants to stop / update / change the model or mode of
   “<task title>”** in <project> — or, for a queue drain, **“wants to drain the queue of
   “<task title>” in <project>”**, saying whether the queued messages would be sent now or deleted
   unsent and that one request drains at most 20 — what
   exactly would change (for an update: the new title, the pin state, the archive state; for a
   config change: the model it would use (`providerId/modelId`, optionally a reasoning level) and
   the permission mode, each shown only when the call asks for it), that a
   stop is the task's own Stop command and the task keeps its conversation, and the buttons
   **Stop Task** / **Don't Stop**, **Update** / **Don't Update**, **Change** / **Don't Change** and,
   for a drain, **Drain Queue** / **Don't Drain** (send) or **Discard Queued** / **Don't Discard**
   (discard)
   (the second of each pair is the default and the cancel button). The same 50-second limit and the same pending limits as task starts apply
   (confirmations are counted together: at most one per connection and three in total). A refused
   or unanswered control answers `refused`; nothing changed.
2. After the answer the window performs the user's own operation for that task: interrupt sends
   the conversation's Stop command through the task's lease (so log-epoch fencing and CommandInbox
   ordering apply, `specs/remote-mcp-access-modes.md`), update calls the same task-service
   calls the task menu uses (rename, pin, archive/restore), and setConfig calls the same
   task-service calls the composer's controls use (`setModel`, the `mode` config option), all
   routed by workspace identity. A config change may name any model `models.list` returns —
   that list is the caller's ceiling, and the sheet still shows exactly what will change.
   The answer carries what the task has now, read back from the task service after the change.
   A queue drain uses the queue panel's own conversation commands — `sendQueuedNow` with
   `sendNowMode: "join"` for send, `deleteQueueItem` for discard — one compare-and-set command at a
   time against the newest snapshot revision, at most 20, stopping at the first item that is no
   longer `queued` or the first rejected command; `compact` maintenance intents are left where the
   runtime consumes them. The answer reports how many messages left the queue and how many remain.
3. An MCP client still cannot answer a task's own tool approvals; stopping is the only thing a
   client may interrupt, and it is always the user's decision in the sheet.

The outside-agent access-mode grants (row 3061, `specs/remote-mcp-access-modes.md`) keep answering
these same window handlers in process, admitted by the grant's mode and scope instead of a sheet.

### MCP tools (what the client sees)



| Tool | Input | Notes |
| --- | --- | --- |
| `list_workspaces` | — | read-only |
| `start_task` | `workspace`, `prompt`, `mode?` (`ask` default, or `plan`) | asks the user in Orvlet first |
| `list_tasks` | `workspace?` | read-only |
| `get_task` | `task_id`, `wait_seconds?` (0–120) | status, pending approval or question (title only), and `result`: the last assistant message once the task is settled. With `wait_seconds` the CLI asks again every 2 seconds until the task settles or the time is up. |
| `read_transcript` | `task_id` | the bounded rows |
| `list_models` | — | read-only |
| `get_usage` | `range?` (`7d`/`30d` default/`all`), `task_id?` | read-only; local usage counts, and with `task_id` the provider-reported rate limits that task's workspace agent last saw |
| `search_knowledge` | `query` (1–500), `limit?` (1–20, default 10) | listed only while a knowledge service is registered; passages marked untrusted |
| `read_project` | `workspace` | read-only; one project's name, remote flag, task count and tasks by status |
| `create_project` | `path` (absolute; parent must exist) | creates a new empty folder and adds it as a project, after the user approves in a native sheet (`projects.create`, `viaAgent`) |
| `clone_project` | `url` (https, `ssh://` or `user@host:path`, no credentials), `path` | clones with the Local Host's clone service after approval; if the clone outlives the answer it returns `cloning: true` and the project appears when it finishes |
| `update_project` | `workspace`, `name` (empty restores the folder name) | renames a project after approval |
| `delete_project` | `workspace` | removes a project from Orvlet's list after approval; files and task history stay; refused while a task runs |
| `search_tasks` | `query` (1–200), `workspace?`, `limit?` (1–200, default 50) | read-only; finds listed tasks whose title, project name or worktree branch contains the text |
| `interrupt_task` | `task_id` | stops the task's current run after the user confirms it in Orvlet (the task keeps its conversation) |
| `update_task` | `task_id` and at least one of `title` (≤200), `pinned`, `archived` | renames, pins/unpins or archives/restores the task after the user confirms it in Orvlet |
| `set_task_config` | `task_id` plus at least one of `model` (`{ provider, model }` from `list_models`, optional `reasoning_level`) and `mode` (`plan`, `edit`, `autoEdit`, `build`, `auto`, `turbo` or `yolo` — the task's permission mode) | sets the task's model or permission mode after the user confirms it in Orvlet; a model that `list_models` does not return is refused before anything changes. The answer reports what the task has now |
| `read_task_queue` | `task_id` | read-only; up to the first 20 queued messages in queue order (`queueItemId`, one-line text ≤300, `kind`) plus the queue's total |
| `drain_task_queue` | `task_id`, `mode?` (`send` default, or `discard`) | empties up to 20 queued messages after the user confirms it in Orvlet: `send` delivers each one now like the queue panel's Send now (Join), `discard` deletes them unsent. The answer reports how many drained and how many remain |
| `edit_task_queue_item` | `task_id`, `queue_item_id`, `text` (1–20,000) | replaces one queued message's text in place (preserving its attachments) after the user confirms it in Orvlet; refuses `/compact` items or items no longer queued (WS-2A) |
| `reorder_task_queue_item` | `task_id`, `queue_item_id`, `before_queue_item_id` (string or `null`) | moves one queued message before `before_queue_item_id` (or to the end when `null`) after the user confirms it in Orvlet; fails cleanly when either item is no longer queued (WS-2A) |
| `promote_task_queue_item_to_steer` | `task_id`, `queue_item_id` | promotes one queued message immediately as steering into the active turn (Send now / Join) after the user confirms it in Orvlet; refuses `/compact`, already-admitted guides, or items no longer queued (WS-2A) |
| `send_to_user` | `message` (1–64 KiB UTF-8 Markdown), `task_id?`, `workspace?` | delivers a verbatim mid-turn Markdown message to the task's window transcript (`tasks.sendToUser`) without repeating it in the final reply; rendered safely via `MessageResponse` (WS-2A) |
| `attachment_prepare_upload` | `name`, `mime_type`, `size_bytes` (1–16 MiB), `type?`, `content_base64?` (≤512 KiB) | prepares a private Main-owned staged upload file (`0600` in `0700` dir) owned by this MCP session (WS-2A) |
| `attachment_discard` | `attachment_id` | atomically removes a pending staged upload owned by this MCP session; refuses sent attachments (WS-2A) |
| `send_task_attachments` | `task_id?`, `message?`, `attachments` (1–8 staged ids) | asks the user to confirm every attachment and message preview in Orvlet, then sends them to the local task via its conversation lease (WS-2A) |
| `background_wait` | `task_ids` (1–20 unique ids), `waiting?` (default `true`), `timeout_seconds?` (0–120, default `30`) | read-only (`readOnlyHint: true`, `destructiveHint: false`); waits up to `timeout_seconds` for bounded background/child tasks to settle (including waiting on human approval/question), or clears wait state when `waiting: false`; never stops tasks or answers approvals (row 3301) |
| `environment_read` | `environment_id?` | read-only (`readOnlyHint: true`, `destructiveHint: false`); returns local server identity (`environment_id`, `label`, `server_version`, `platform`) and strictly allowlisted non-secret environment preferences without leaking credentials, tokens, or env secrets (row 3301) |
| `environment_preferences_update` | `environment_id?`, `caller_task_id?`, plus ≥1 of `default_thread_env_mode`, `new_worktrees_start_from_origin`, `enable_provider_update_checks`, `background_activity`, `source_control_writing_style` | destructive write (`readOnlyHint: false`, `destructiveHint: true`); requires a live running non-subagent caller task in `default` or `full-access` mode (refuses `plan`/`read-only`, subagents, and settled tasks); merges omitted fields unchanged, preserves existing permission modes, and never writes credentials or proxies (row 3301) |
| `parity_ledger_query` | `workspace_path?`, `workspace_identity?`, `ledger_dir?`, `version_id?`, `row_id?`, `status?`, `app?`, `search?`, `open_only?`, `limit?` (1–100, default 25) | read-only (`readOnlyHint: true`, `destructiveHint: false`); queries a local workspace's Project Parity Ledger through `IParityLedgerService`, returning metadata, counts, source-audit summary, and matching rows (`specs/project-parity-ledger.md`, row 3433) |
| `parity_ledger_verify_hashes` | `workspace_path?`, `workspace_identity?`, `ledger_dir?`, `version_id?` | read-only (`readOnlyHint: true`, `destructiveHint: false`); live-verifies every pinned file SHA-256 in the selected source-audit snapshot against disk bytes and Git HEAD (`specs/project-parity-ledger.md`, row 3433) |
| `parity_ledger_append_version` | `workspace_path?`, `workspace_identity?`, `ledger_dir?`, `title`, `date?`, `notes?`, `added?`, `changes?` | write (`readOnlyHint: false`, `destructiveHint: false`); appends an immutable `v(N+1)` version via `IParityLedgerService`; requires a writable non-subagent caller (`default`/`full-access`), refusing `plan`/`read-only`/subagents (`specs/project-parity-ledger.md`, row 3433) |
| `parity_ledger_export` | `workspace_path?`, `workspace_identity?`, `ledger_dir?`, `output_dir?` | write (`readOnlyHint: false`, `destructiveHint: false`); exports a standalone offline-ready Clean Pro HTML + JSON ledger bundle inside a workspace-contained directory via `IParityLedgerService`; requires a writable non-subagent caller (`specs/project-parity-ledger.md`, row 3433) |
| `tool_search` | `query` (1–500), `category?`, `limit?` (1–20, default 10) | listed only in `--progressive` mode; searches permitted Orvlet MCP tools by exact name, category or keyword, returns matching tool schemas, unlocks them for this MCP session, and emits `notifications/tools/list_changed` when new tools are unlocked (WS-2A) |

Read-only tools carry `readOnlyHint: true`. Results are JSON text plus `structuredContent`.

### Failure semantics

- Bridge file missing, socket missing or refusing, or the switch off: every tool returns an MCP
  tool error (`isError: true`): "Orvlet is not running, or “Use Orvlet from other apps” is off
  (Settings → MCP). Nothing was done." For `start_task` it adds "Orvlet never approves anything on
  its own." Nothing is started, queued or remembered for later.
- Unsafe bridge file or socket permissions: the tool error names the problem; the CLI does not
  connect.
- No window answers within 20 seconds (the 50-second confirmation plus 20 seconds for `tasks.start`):
  `unavailable`, "Orvlet did not answer." Nothing is retried.
- A task not listed by any window: `not_found`.
- A window that closes during a request fails it (`unavailable`).
- Errors never contain the token, the bridge file contents or credentials.

### Security notes

- Any process of the same macOS user that can read the bridge file can use the bridge; the
  folder and file permissions keep other users out. This is the same trust boundary as the user's
  own files. The confirmation sheet and the per-tool approvals are what keep an MCP client (or
  another local process) from doing more than the user allows.
- The bridge cannot answer approvals, choose Full access or "Edit automatically", or reach any
  command other than `createSession` with a first input and, after its own confirmation,
  `sendText` with plain text to an existing task (`tasks.send`).

## Part 2: MCP tool inspector

Settings → MCP → a server row → **Inspect** (connected servers only) opens a panel with:

- **Tools**: name, title, description, annotations, input schema and output schema (pretty JSON).
- **Resources** and **resource templates** (when the server offers resources).
- **Prompts**: name, description and arguments (when the server offers prompts).
- **Run a tool**: pick a tool, edit JSON arguments (prefilled `{}`), **Run**. The raw result
  (`content`, `structuredContent`, `isError`, `_meta`) is shown as JSON, unmodified apart from
  pretty-printing; text over 200,000 characters is cut and marked.

### Where it runs

- The same agent process that lists MCP statuses for Settings (`mcp/list`, the Host's MCP status
  process) answers two new methods, routed through `IMcpSyncService` → `IOrvletAgentService`
  exactly like `mcp/list`:
  - `mcp/inspect` `{ workspace, serverName }` → `{ tools, resources, resourceTemplates, prompts,
    capabilities, errors }`. Only an already connected server is inspected ("This server is not
    connected. Refresh the list and try again."); inspecting never starts a connection. Prompts
    come from `prompts/list` (a new optional `McpPort.listPrompts`), only when the server
    advertises `prompts`.
  - `mcp/inspectCallTool` `{ workspace, serverName, toolName, arguments, confirmed }` →
    `{ outcome: "done", result }`, `{ outcome: "confirm", title, subject }` or
    `{ outcome: "denied", message }`.
- There is no other inspector in the codebase; the Request inspector (`specs/request-inspector.md`)
  shows model requests and is unrelated.

### Approval

The inspector call follows the same rules as a model's call of that tool
(`mcp__<server>__<tool>`):

- A project **deny** rule for the tool refuses the call, with the rule's reason when it has one
  ("Denied by your rule: …"). This is decided in the agent, not the renderer.
- An **allow** rule runs it.
- Otherwise it **asks**: the agent answers `confirm` with the same plain-English title the
  permission panel uses ("Use “tool” from server?"), the panel shows a confirmation with **Run
  once** and **Cancel**, and only a confirmed request (`confirmed: true`) runs. There is no
  "always" choice here; rules are managed in Settings → Command sandbox → Permission rules.
- When the rules cannot be read the call is not run.
- The call is logged (server, tool, outcome, duration; never the arguments or the result).

## Verification

- `apps/orvlet-cli/packages/cli/test/mcp-serve.test.ts`: an in-process MCP client over stdio
  streams against the server: `initialize`, `tools/list` (knowledge tool only with the
  capability), `tools/call` against a fake bridge on a real Unix socket (hello with the token,
  every method), refusal when the bridge file is missing, when the socket refuses, when the file's
  permissions are unsafe, and when the app refuses (`refused`, `not_found`); `get_task` waiting;
  the token never appears in stderr, logs, results or errors.
- `tests/mcp-bridge-server.test.ts`: Main's listener on a real socket: folder and socket modes,
  the bridge file, token check, lockout, line limits, in-flight limit, request validation,
  `tasks.start` confirmation (confirmed, declined, timed out) and relay, the pending-start caps (one
  per connection, three in total), turning off (pending requests fail, files removed), and that no
  log line contains the token.
- `tests/mcp-bridge-server.test.ts` also covers `tasks.send`: the task lookup, the confirmation
  (sent, declined, unknown task), the shared pending limit and the relay.
- `tests/mcp-bridge-start-sheet.test.ts`: the sheet text, a short prompt shown whole, and a long
  prompt shortened with its total length stated.
- `packages/ui/test/mcpBridgeProjection.test.ts`: workspaces, tasks, models and the start
  decision (`build`/`plan` only, workspace keys, remote identities never matched by path); the
  knowledge search registration passes only local projects and maps results to citations; the usage
  projection keeps only bounded summary and per-model counts, caps models and providers, and drops
  credential references and task titles.
- `apps/orvlet-cli/packages/cli/test/mcp-serve.test.ts`: `get_usage` is listed, forwards `range`
  (default `30d`) and `task_id` to `usage.read`, and returns the bridge answer unchanged.
- `tests/fixtures/mcp-usage-bridge-real-app.row3077.mjs` (real app, row 3077): source Electron
  on a disposable profile with a real loopback llama-server model; the bridge is enabled in
  Settings, a scripted MCP client drives the built `orvlet mcp serve` over stdio, `get_usage`
  before the turn is all zeros, after one real turn the summary and per-model counts move to
  that turn's tokens, `task_id` attaches the (empty, honestly noted) local-server rate limits,
  an unknown `task_id` is a tool error, and no payload carries credential material, message
  text or the bridge token.
- `packages/services/test/knowledgeCollections.test.ts`: `searchForMcpBridge` searches global and
  open local workspace collections, never a remote identity or a path-only match of one.
- `apps/orvlet-cli/packages/cli/test/mcp-serve.test.ts`: `search_knowledge` text is wrapped as
  untrusted and tags inside passages are neutralized.
- `apps/orvlet-cli/packages/adapters/test/mcp-inspect.test.ts` and
  `apps/orvlet-cli/packages/bootstrap/test/mcp-inspect.test.ts`: against a fake stdio MCP server,
  listing tools with schemas, resources, templates and prompts; a tool call with deny, allow and
  ask rules (`confirm` then `done`).
- Real app, isolated profile: turn the switch on, copy the snippet, drive `orvlet mcp serve` with a
  scripted MCP client, confirm and decline a start, see the approval in the app; open the
  inspector on a fake server and run a tool. What was not exercised is reported as such.


### Joined external-message acceptance

`specs/headless-cli.md` defines the qualified real-app `orvlet send` gates. That fixture must use this
production socket/controller/relay and the task's conversation lease, including actual native
**Send**/**Don't Send** clicks. A fake bridge or an overridden `dialog.showMessageBox` proves only a
narrower boundary and cannot satisfy the joined acceptance. CLI success proves command admission;
provider request order and restart-restored transcript separately prove delivery and persistence.

On 2026-09-27, source-desktop receipt `orvlet-acp-test-ln2ceq/receipt.json` passed 8/8 checks with
actual CUA clicks on all three native sheets. It covers saved/nonselected and busy queued task
messages, explicit decline, unknown/off refusals, private socket/file permissions and transcript
restoration across app/Host restarts. A scripted loopback provider exposed order; no actual model
inference or remote Host delivery is implied.

## Workspace transfer (row 3176)

`move_task(task_id, workspace)` uses `tasks.move` and always shows the source task window's native
confirmation sheet naming the exact destination workspace key. The destination must already be
open in that window. Main pins the source workspace key shown on the sheet into the relayed request;
the window refuses a changed source or an ambiguous task id across workspace identities. The window resolves its actual identity and remote session id, then invokes
the existing task service owner. The runtime safe point, durable binding change and derived index
projection follow `specs/app-control-tools.md`, “Task-control tools”. Read-only callers cannot invoke
the method. No task starts, transcript copy or cross-host fallback substitutes for a move.

### Exact tag confirmation (row 3176 review repair)

MCP `update_task` tags are carried in the runtime-validated Main confirmation payload and native
sheet before the window receives the write. The sheet lists every requested tag as an exact JSON
string; `tags: []` explicitly says that all tags will be cleared. A mixed update shows tags as well
as every other requested change. A declined tag or clear-all request never reaches the window.

MCP config changes also validate the complete target model/reasoning/mode tuple before either
setter. The same pure target-options validator is shared with in-app config admission; the MCP
CLI's caller model-list ceiling and native confirmation remain separate earlier boundaries.


### MCP move recovery admission (row 3176 review 7d5bc5ae)

A move retry may observe both the old source A projection and the destination B projection after
runtime persistence succeeded but derived index relocation failed. Projection rows carry the
runtime's immutable positive creation timestamp alongside the task id. The bridge preserves each
workspace-scoped row rather than deduplicating distinct scopes by id. Main permits exactly two
workspace identities only when one is the requested destination and both rows have the same
positive creation timestamp. More scopes, mismatched or missing identity evidence remain ambiguous
and refuse before confirmation. The sheet pins A and B, and decline never dispatches a write.

The renderer worker selects the approved A entry from all groups, validates every locally visible
projection against the approved A/B pair and recovery identity, and retains exact workspace/remote
lease routing. A must be locally present; B may be listed by another window, so its local absence
does not replace the service requirement for both index projections and an actual durable B. Before dispatch a changed projection refuses rather than selecting the destination from an id-keyed
map. After dispatch the admitted route stays pinned: expected source-projection removal must not
replace the pending owner result with a spurious ambiguity response. Main and renderer facts
are admission evidence only: they cannot authorize a durable move or merge task identity.

Recovery is explicit in the runtime-validated task-service request and is reconciliation-only.
The task service requires matching A/B projections and the expected immutable timestamp, reads
B's actual durable runtime binding, then uses the existing immutable identity and transactional
scoped/organizational metadata reconciliation. Missing/mismatched durable B or projection identity
refuses with zero durable moves and no index mutation. Even if a projection disappears between
approval and service admission, recovery never falls back to issuing a new durable move. No receipt
queue, second state owner, automatic retry, or relaxed arbitrary-duplicate admission is introduced.


### Destination live index after a move

Source Electron acceptance exposed a pre-existing destination sessions-index publisher remaining
empty after the durable move and derived task-index relocation succeeded. A successful move must
also become visible to already subscribed destination lists, without resuming a conversation or
running a model. After relocation, the task-service owner explicitly reads the exact destination
task through the existing public session-list accessor with `refreshIndex: true`. Recovery uses
that same scoped read for both durable binding confirmation and projection refresh.

This additive, runtime-validated list option requires an explicit workspace and bounded session ids.
The runtime list owner first filters actual persisted identities and temporary/hidden membership,
then asks its existing sessions-index gateway to merge only missing stored summaries for those ids
and flush normal deltas to existing subscribers. Existing live summaries are not overwritten. The
owning destination runtime performs publication even when it is a different process from source A.
There is no second accepted queue, copied task, implicit resume, or automatic retry. A failed
publication is reported as an already-moved task with an explicit destination-refresh failure.

Destination refresh and source-index removal reuse the gateway's existing per-workspace publisher
registry serialization. Removal awaits any in-flight stored-summary refresh, including removal of
a previously absent id, so a delayed read cannot resurrect a task after a later move. Gateway
disposal rejects late refresh work. This is derived-index ordering, not a new session state owner.


### Canonical creation identity

Live and stored summaries must use the same persisted session creation timestamp. A bootstrap
record's provisional `Date.now()` is not an immutable identity. The runtime's first persistence
captures the timestamp returned by its existing SessionStore owner and includes it as optional
`sessionCreatedAt` on the ordinary first-input title event. Bootstrap validates that positive
integer fact and updates the existing record before projecting the event. An unpersisted runtime
publishes creation time zero until persistence, so the existing projection cannot freeze a
provisional positive timestamp. Existing stored rows/events are not rewritten; no tolerance,
name matching, new identity cache, or approximate duplicate merge is allowed.


### Queue acknowledgement and projection ordering

A command ACK can arrive before its live conversation frame. After an accepted or duplicate drain
command, both agent surfaces must wait for the same owning store to reach the command's revision
and show that selected item removed or no longer queued before counting it, reading the total, or
issuing another CAS command. A generic unrelated revision does not confirm that item's effect.
The whole projection wait is bounded to 15 seconds; cancellation or disconnection stops further
writes and refuses a stale successful total. This is a read barrier on the existing owner, not a
second queue, optimistic subtraction, command retry, new persistence, or speculative revision.
Rejected commands still stop draining; their reported decision revision is observed when present.

### Pending request contents (row3176)

MCP `get_task` / `tasks.read` includes `pendingContents` from the same read-only live owner projection used by `app_read_task_pending`; the CLI view returns it as `pending_requests`. Ordinary question text/choices and approval requested actions are readable, while private/sensitive contents remain redacted, answer drafts and credential URLs are excluded, and truncation/total bounds remain explicit. This adds no answer or approval endpoint and does not alter the remote-control protocol. The existing task detail and human-answer guidance remain compatible.

## Progressive tool discovery and orchestrator extensions (WS-2A)

### Progressive MCP tool discovery (`--progressive` / `tool_search`)

- **Default-off compatibility.** Without `--progressive` (or `OrvletMcpServerDeps.progressive: true` / `ORVLET_MCP_PROGRESSIVE=1`), `orvlet mcp serve` exposes the full permitted tool catalog on `tools/list` and does not list `tool_search`.
- **Compact initial core catalog.** When progressive mode is enabled, the MCP server advertises `capabilities.tools.listChanged: true` and initially lists only the core tools (`list_workspaces`, `list_tasks`, `start_task`, `get_task`, `send_to_user`, and `tool_search`), intersected with any `--tools` allowlist and subagent hiding rules.
- **Session-scoped unlock and notification.** Calling `tool_search` searches across the session's permitted tool catalog (including tasks, queue, projects, issues, PR/CI/review guides, visual replies, staged attachments, secrets, models/usage, knowledge, and messaging) by exact name, category, keywords, title, or description. Matching tools are returned with their schemas, added to the session's unlocked set so subsequent `tools/list` calls include them, and `notifications/tools/list_changed` is emitted whenever at least one newly unlocked tool is added.
- **Allowlist and subagent invariants.** `deps.tools` allowlists and `deps.isSubagent` watch-tool hiding (`watch_pull_request`, `unwatch_pull_request`) are applied before search, unlock, listing, and execution. Progressive search can never discover, unlock, list, or execute a disallowed or subagent-hidden tool.

### Mid-turn verbatim Markdown delivery (`send_to_user`)

- **Bounds and identity.** `message` must contain non-whitespace content and fit within 64 KiB (`65,536` UTF-8 bytes) verbatim without trimming Markdown formatting. Main resolves the owning window by `taskId` (and optional `workspace` key), refuses ambiguous task ids that appear under multiple distinct workspace identities when `workspace` is omitted, pins the resolved workspace key (`workspaceIdentity?.trim() || workspacePath`), stamps the authenticated bridge client label (`senderName`), and relays `tasks.sendToUser` to that window. Message text is never logged.
- **Window transcript ownership and safety.** The owning window validates the live task entry and exact workspace key, appends the message to its bounded in-memory verbatim transcript store (keyed by `(workspaceKey, taskId)`, max 50 messages per task and 200 tracked tasks, cleared when the bridge stops), and renders it inside the task timeline through `MessageResponse` (preserving click-to-load remote images, workspace-confined local images, and no HTML execution). Verbatim messages are presentation-only and never injected into model prompts or tool approvals.

### Staged attachments (`attachment_prepare_upload`, `attachment_discard`, `send_task_attachments`)

- **Main-owned private staging.** Main owns `{userData}/mcp-bridge/attachments/` under mode `0700` (verified non-symlink, owned by current UID). Each prepared upload validates a sanitized basename (≤200 chars, no path separators or control characters), strict MIME syntax (rejecting executable binary MIME types), size bounds (`1` byte to `16 MiB`), and type consistency (`image` requires `image/*`). Small uploads (≤512 KiB) may include `content_base64` inline; larger files write their exact `size_bytes` bytes to the mode-`0600` staged file path returned by `attachment_prepare_upload`.
- **Ownership, bounds, and atomic cleanup.** Each MCP server session generates an opaque per-session `ownerId` (never logged). Pending uploads are capped at 32 per owner / 128 total with a 1-hour TTL and swept automatically; unclaimed pending uploads are removed when the bridge turns off or quits. Only the preparing `ownerId` may discard or send a staged upload. `attachment_discard` atomically removes a pending upload and refuses already-sent (`claimed`) uploads.
- **Confirmation gate and local-task boundary.** `send_task_attachments` accepts 1–8 distinct staged attachment ids (combined ≤64 MiB), verifies ownership, non-expiry, regular non-symlink mode-`0600` file owned by current UID, and exact on-disk size before showing a native Main confirmation sheet listing every attachment (name, MIME, size) and message preview (counted toward the shared pending-confirmation limit). Remote-workspace tasks are refused because staged paths are local to this Mac. Declining or timing out leaves attachments unclaimed and relays nothing. After explicit user approval, Main atomically claims the staged uploads and relays `tasks.sendAttachments` to the task's owning window, which dispatches V4 `sendText` through the task's conversation lease.

### Per-item queue operations (`edit_task_queue_item`, `reorder_task_queue_item`, `promote_task_queue_item_to_steer`)

- Extends `tasks.queue` while preserving `list` and `drain` unchanged. Each mutating per-item action (`edit`, `reorder`, `promote_to_steer`) resolves the task window in Main, counts toward the shared pending-confirmation limit, and requires explicit confirmation on a native Main sheet naming the exact change before relaying to the task's window.
- In the window, `runTaskQueueControl` checks the live V4 snapshot first and fails cleanly with `refused` when `queueItemId` (or `beforeQueueItemId` on `reorder`) is missing or no longer `queued`, when `edit` or `promote_to_steer` targets a `/compact` maintenance item, or when `promote_to_steer` targets an already-admitted guide.
- Validated actions dispatch the existing CAS V4 commands (`editQueueItem` preserving attachments, `reorderQueueItem`, and `sendQueuedNow` with `sendNowMode: "join"`) with `baseRevision` and wait for the same 15-second live projection revision barrier before returning.

### WS-2A verification

- `apps/orvlet-cli/packages/cli/test/mcp-serve-ws2a.test.ts`: progressive `--progressive` core listing, `tool_search` keyword/category/exact-name matching, session unlock + `notifications/tools/list_changed`, strict `--tools` allowlist and `--subagent` watch hiding enforcement, `send_to_user`, staged attachment prepare/discard/send, and per-item queue edit/reorder/promote_to_steer MCP tool routing.
- `tests/mcp-bridge-ws2a.test.ts`: Main `McpBridgeController` + `McpBridgeAttachmentStore` + confirmation sheet wording/refusal/timeout + per-session ownership + symlink/size/TTL/cleanup checks + ambiguous cross-identity refusal + `runTaskQueueControl` per-item edit/reorder/promote_to_steer CAS & stale-item rejection + `verbatimMessagesStore` workspace-identity isolation.

## Control MCP tools (`background_wait`, `environment_read`, `environment_preferences_update`, row 3301)

Extends `apps/orvlet-cli/packages/cli/src/mcp-serve/` with three control tools validated by strict
Zod/JSON schemas and registered with `tool_search` progressive discovery:

- **`background_wait` (`orchestrator-tool-schemas.ts`, `orchestrator-tools.ts`, `server.ts`):**
  - Annotations: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.
  - Input: `task_ids` (1–20 unique non-empty ids, max 512 chars each), optional `waiting` (boolean, default `true`), and optional `timeout_seconds` (integer 0–120, default `30`).
  - Waits in bounded polls (via `tasks.read` or an injected `backgroundWait` handler) until all matched tasks leave `"running"` (settling on `"done"`, `"failed"`, `"stopped"`, `"approval"`, or `"question"`) or `timeout_seconds` elapses; when `waiting: false`, returns current matched/unmatched state immediately without polling. Never stops tasks or answers approvals.
- **`environment_read` (`environment-tools.ts`, `server.ts`):**
  - Annotations: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`.
  - Input: optional `environment_id` (refuses mismatched environment ids).
  - Returns `{ environment_id, label, server_version, platform, preferences }` with strictly allowlisted non-secret preference fields (`default_thread_env_mode`, `new_worktrees_start_from_origin`, `enable_provider_update_checks`, `background_activity: { profile }`, `source_control_writing_style: { mode, follow_change_request_templates, custom_instructions, truncated }` where `custom_instructions` is capped at 4,000 characters on read with `truncated: true` when longer). Never returns credentials, tokens, API keys, or arbitrary environment variables.
- **`environment_preferences_update` (`environment-tools.ts`, `server.ts`):**
  - Annotations: `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`, `openWorldHint: false`.
  - Input: optional `environment_id`, optional `caller_task_id`, and at least one allowlisted preference field (`default_thread_env_mode`, `new_worktrees_start_from_origin`, `enable_provider_update_checks`, `background_activity`, `source_control_writing_style`). Unknown keys (including permission modes, proxies, and credentials) are rejected by strict Zod parsing.
  - **Caller gate:** Refuses subagents (`isSubagent: true`), requires a live running caller task (`caller_task_id` or `--task-id`, verified live via the caller-access port or `tasks.read` with `status === "running"`), and requires `default` or `full-access` caller mode (explicitly refusing `plan` and `read-only` callers). Omitted fields remain unchanged, `custom_instructions: ""` clears custom instructions, and existing task permission modes are never altered.
  - **Live authorization.** When a server has a task ID, preference changes are bound to that
    task. The window projects only a write classification from the same live snapshot as task
    status. A plan flag overrides the underlying Build mode. A read-only or unresolved profile,
    an unknown mode and an older window without the classification grant no access. A caller
    mode supplied by the server can restrict access further. A trusted caller-access verifier
    can supply the live classification directly. Ordinary task reads still work with older windows.
    Build, Ask and automatic edit modes use default access. Full access and Turbo use full
    access. Reserved Auto, read-only agents, sandboxed Workspace permission profiles and
    unresolved identities cannot change environment-wide preferences. External agents must
    report a single current, supported mode matching any saved selection. A restricted
    execution role always prevents writes. An external Ask option can describe a read-only
    session, so the desktop requires an explicitly writable external mode. A Planner session
    must have left planning before it can change preferences. Desktop writes need a running
    primary turn or goal continuation. Warming up, compaction alone and delegated tasks cannot
    authorize them. A child borrowing the parent's MCP connection cannot discover or call the
    environment update tool. The verifier and the desktop accept the same native edit modes.
  - **Backing store:** Uses an injected `EnvironmentToolsBackend` or an atomic mode-`0600` local preferences JSON store (`~/.orvlet/v2/environment-preferences.json`, overridable via `ORVLET_ENVIRONMENT_PREFERENCES_FILE` for isolated testing) serialized by an in-process write queue.
  - **Desktop background activity.** Only an explicit update of `background_activity.profile` creates a fresh request ID. The atomic file stores that ID beside the preferences. Other patches preserve it. The ID stays local and is omitted from tool responses. An unreadable store blocks changes until the user repairs it. See `background-activity.md` for how the desktop applies a request.
- **Progressive discovery (`tool-exposure.ts`):** Registers `background_wait` under category `"tasks"` and `environment_read`/`environment_preferences_update` under category `"environment"`, obeying `--tools` allowlists.
- **Verification (`apps/orvlet-cli/packages/cli/test/mcp-serve-control-tools.row3301.test.ts`):** Covers schemas, annotations, progressive `tool_search` discovery, `background_wait` settling/timeout/unmatched/`waiting: false`, `environment_read` identity + zero credential leakage + 4,000-char truncation flag, and `environment_preferences_update` live full-access/default enforcement, refusal of plan/read-only/subagent/non-running callers, partial merge, clearing `custom_instructions`, and permission-mode preservation.

## MCP 2.x hardening & Skills publication (SDK `2.4.0`)

- **`--skills-dir <dir>` / `ORVLET_MCP_SKILLS_DIR`:** Optional local skills folder published through
  `@modelcontextprotocol/server@2.4.0` `loadSkills()` and `SkillsExtension.attach()` (`specs/mcp-skills-extension.md`).
- **Input DoS guard (`maxToolInputElements = 10_000`):** Every `tools/call` validates that the JSON
  argument tree contains at most `10_000` elements before schema parsing, returning JSON-RPC `-32602`
  (`InvalidParams`) on oversized inputs (matching CVE-2026-111768 / SDK `2.4.0`).
- **List caching hints (`SEP-2549`):** `tools/list` emits `cacheScope: "private"` with `ttlMs: 30_000`
  in standard mode and `ttlMs: 0` in `--progressive` mode (where `tool_search` dynamically unlocks tools).
