# External coding agents (ACP client)

## Goal

A user can start a task that is carried out by another coding agent installed on the machine
(Claude Code, Codex, Gemini CLI, Goose, OpenCode, Orvlet's own `orvlet acp`, or any command the user
adds) instead of Orvlet's built-in agent. Orvlet talks to that agent over the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP v1, the same schema release as
`specs/acp.md`) as the **client**, shows its work in the normal task timeline, routes its approval
requests to Orvlet's approval panel, and runs it in its own Git worktree by default.

Orvlet never installs an agent, never signs in for it, never reads another tool's credential or
configuration files, and never answers an approval by itself. The external agent uses its own login,
its own model and its own permission rules.

Starting another agent's own terminal interface against a local model, and writing that agent's
configuration on the user's explicit **Set up** (with a preview, a backup and Restore), are agent
launchers (`specs/agent-launchers.md`), not ACP tasks.

## Terms

- **Agent**: the program that carries out a task. **Orvlet** (the built-in agent) is the default.
- **External agent**: an ACP agent started as a subprocess over stdio. It has an `id` (lowercase
  letters, digits and `-`, at most 40 characters), a `title`, a `command` and `args`.
- **AG-UI endpoint agent**: the second kind of external agent — an HTTP endpoint on this computer
  instead of a subprocess, added with `aguiUrl` rather than `command`. It shares this document's
  catalog, Settings, Agent menu, bindings, timeline and approval-free ownership; only the transport
  and what Orvlet can answer differ (`specs/ag-ui-agents.md`).
- **Agent binding**: the external agent currently assigned to a task. It starts with the choice made
  when the task is created, and the task's runtime can change it for later turns without creating a
  new task. When the active binding is Orvlet, the built-in agent carries out the task's turns.

## Ownership

- **Local Host** (`packages/services/src/external-agents/`, `IExternalAgentService`): lists the
  catalog with availability for the Agent menu and Settings, and reads and writes the user's custom
  entries. It never starts an agent.
- **Agent runtime of the workspace** (the Orvlet CLI process the Host already owns over stdio,
  `specs/process-lifecycle.md`): owns the ACP connection of each task, because it owns the task's
  session state (turns, approvals, stop, persistence, the v4 conversation projection). An external
  task is an ordinary Orvlet session whose turns are carried out by the ACP connection instead of
  the model loop. There is no second task store, timeline or approval path.
  - Client side: `apps/orvlet-cli/packages/adapters/src/external-agent/` (process, JSON-RPC peer,
    ACP session).
  - Runtime side: `apps/orvlet-cli/packages/core/src/runtime/methods/external-agent-turn*.ts`
    (turn lifecycle, events, persistence, approvals) behind the `ExternalAgentPort` contract
    (`@orvlet/contracts`).
  - Binding: `apps/orvlet-cli/packages/bootstrap/src/app/external-agent-binding.ts`.
- **Main** owns nothing here.
- The renderer only ever sends an agent **id**. The command line is resolved on the machine that
  runs the agent runtime (for a remote workspace, the remote host), from the built-in catalog and
  that machine's custom entries. A command never travels over the protocol.

## Catalog and detection

Built-in entries (`@orvlet/shared/external-agents`). The first candidate command found on `PATH`
is used.

| id | Title | Candidates (command + args) | Install hint |
| --- | --- | --- | --- |
| `claude-code` | Claude Code | `claude-agent-acp`, `claude-code-acp` | `npm install -g @agentclientprotocol/claude-agent-acp` |
| `codex` | Codex | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp` |
| `gemini` | Gemini CLI | `gemini --experimental-acp` | `npm install -g @google/gemini-cli` |
| `goose` | Goose | `goose acp` | See block.github.io/goose |
| `opencode` | OpenCode | `opencode acp` | `npm install -g opencode-ai` |
| `orvlet-acp` | Orvlet (ACP) | `orvlet acp` | Install the Orvlet command line tool |

- Detection is a `PATH` lookup of the command name only (executable regular file, `PATHEXT` on
  Windows). Only absolute `PATH` entries are searched: empty and relative entries (`.`, `bin`)
  would resolve against the current directory, which may be an untrusted project, and are ignored. Nothing is executed, downloaded or installed to detect an agent. The `PATH` is the one
  the Host and runtime already use for tools (the captured login-shell `PATH`).
- **Late CLI readiness (row 3302).** The Local Host watches its absolute PATH directories, including
  directories that appear after startup. A changed Host PATH replaces the watch set. Coalesce changes
  and check only missing, enabled, permitted commands from the most recent agent list, using the same
  executable-file lookup as normal discovery. Detection never runs a CLI, contacts a service or reads
  a credential. A new executable sends a payload-free availability event through that Host's agent
  service. Open Settings, the agent picker and the model picker's harness list subscribe
  to their own Host while visible. The model picker retains its debounced opening refresh
  and ignores late replies after close. Standalone Hosts monitor the PATH of their own
  process, including when serving a remote workspace. Disposal cancels pending discovery
  notifications. A driver that exits unexpectedly keeps its last reported native resume
  support for residency decisions until its next connection.
  No path, credentials, or configuration are sent in the event. Dispose watches and subscriptions
  with the Host and view. A failed lookup leaves the command unavailable until a later change or
  explicit refresh.
- A built-in entry that is not found is listed as **Not installed** with its install hint (shown as
  text the user can copy). It cannot be chosen; there is no button that does nothing.
- Presence on `PATH` does not prove that the program speaks ACP (for example an unrelated program
  named `goose`); a program that does not answer `initialize` fails the first turn with a clear
  error (below).

### Custom entries

`~/.orvlet/cli/external-agents.json` on the machine that runs the agent runtime, written only by the
Host's Settings page or by the user:

```json
{ "version": 1, "agents": [
  { "id": "my-agent", "title": "My agent", "command": "/usr/local/bin/my-agent",
    "args": ["--acp"], "env": ["MY_AGENT_TOKEN"] } ] }
```

- `command` is an absolute path or a bare name looked up on `PATH`; `args` at most 32 strings;
  `env` at most 32 environment variable **names** (never values) that are passed through to the
  agent when they are set in Orvlet's environment.
- A custom `id` must not equal a built-in id or `orvlet`. Ids are unique; duplicates after the first
  are ignored.
- The file is read asynchronously on every catalog listing and at the first turn of a task. A
  missing file is an empty list. An unreadable or invalid file is reported (Settings shows the
  error; the runtime logs it) and read as an empty list; it is never rewritten silently. Writes are
  atomic, mode 0600, and preserve unknown fields of other entries.

### ACP Registry (row 3093)

Settings → Coding agents → **ACP Registry** lists agents from the public Agent Client Protocol
registry (`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`).

- **One explicit request.** The registry is fetched only when the user presses **Refresh registry**
  (one HTTPS GET, 5 MiB cap, 20 s timeout). Opening Settings, starting a task or any timer never
  fetches it; a failed fetch shows its message and is not retried. The list is kept in memory only.
- **Search** filters the loaded list by name, id and description, locally.
- **Add** opens a confirmation that shows name, id, version, source (the registry URL and the
  distribution kind: binary, npm package) and licence, and says the agent is third-party code that
  Orvlet did not write or review. Nothing is downloaded until the user confirms; the service refuses an
  install call without `confirmedDownload: true`.
- **Install** goes into an Orvlet-owned folder `~/.orvlet/cli/agents/<id>/` (next to
  `external-agents.json`). A binary distribution downloads the archive for this platform over HTTPS
  only, verifies SHA-256 when the registry gives one (a mismatch deletes the download and fails), then
  extracts it with `tar`/`unzip`; an npm distribution runs `npm install --prefix <folder> --ignore-scripts
  <package>@<pinned version>`. An entry without a pinned version or without a distribution for this
  platform is not installable. Archive paths that escape the folder are rejected.
- The agent is then written to `external-agents.json` as a custom entry (absolute `command` inside the
  managed folder, `args` from the registry) carrying a `registry` object (`id`, `version`, `source`,
  `license`, `managedDir`); it appears in the Agent menu like any custom entry. The registry never
  changes a built-in entry or a hand-written one.
- **Remove** of an entry that has `registry.managedDir` deletes that folder (only when it lies inside
  `~/.orvlet/cli/agents/`) and the entry; other files are never touched. The executable override
  (editing the entry's command) keeps working.
- No telemetry, no automatic update and no background registry or agent check.

### Harness bundles

A harness bundle is one JSON file the user can hand to another install:

```json
{ "format": "orvlet-harness-bundle", "version": 1,
  "description": "Local review harnesses",
  "agents": [
    { "id": "review-harness", "title": "Review harness",
      "command": "/usr/local/bin/review-harness", "args": ["--acp"], "env": [] } ] }
```

- **Import**: Settings → Coding agents → **Import harness bundle…** reads a file the user chooses
  (at most 1 MiB), validates every entry with the same schema as the custom-entry document, and
  writes each valid entry through the Host's custom-entry service into `external-agents.json`.
  Invalid or duplicate entries are skipped with their reason; a bundle with no valid entry imports
  nothing. The file is a document, not an installer: no command runs, nothing is downloaded, and a
  built-in id or `orvlet` cannot be replaced. Credentials are never part of a bundle (only
  environment variable **names** in `env`).
- **Export** is the document itself: `external-agents.json` and a bundle share the entry schema, so
  copying the `agents` array into a bundle (and back) loses nothing.

## Providers and protocols (rows 3108-3115, 3236)

The catalog covers every provider T3 Code supports. A provider is **catalog data plus a protocol
adapter**, never an agent-id check in a generic path.

- **Protocol per command.** Each candidate command carries `protocol` (default `acp`):
  `acp`, `codex-app-server`, `claude-stream-json`, `pi-rpc`, `muse-msp`, `cursor-local`. The runtime resolves the
  first installed candidate and picks the adapter from its protocol (`NATIVE_DRIVERS` in
  `external-agent-binding.ts`). The generic ACP path and the shared `NativeExternalAgent` never read an
  agent id.
- **Cursor local runtime (row 3109).** Cursor (`cursor-agent acp`, fallback `cursor agent acp`) runs
  through the dedicated `cursor-local` protocol adapter (`specs/cursor-local-agent-row3109.md`):
  full model and parameter negotiation (including parameterized bracket overrides), streaming, image
  attachments, interrupt, queued messages via `CommandInbox`, read-only Cursor MCP/plugin discovery
  from disk with strict secret redaction, explicit **Restart agent session** (`restartExternalAgent`),
  read-only task children (both parent timeline child rows and fail-closed read-only tool/permission
  boundaries), and an optional user-supplied Cursor API key in Orvlet's Host credential store with
  clean Sign out.
- **ACP flavors are data.** Antigravity (`agy acp`), Grok Build
  (`grok agent stdio`), Kiro (`kiro-cli acp --agent-engine=v3`), fx (`fx acp`) and OpenCode
  (`opencode acp`) are catalog entries over the one ACP adapter. An entry may carry a `loginHint`
  (text only). Detection is still a PATH lookup that runs nothing. Grok Build is accepted on the
  user's own sign-in (`docs/parity-workstreams/receipts/row3110-grok-20261113/`): the catalog probe
  records grok-4.7, four reasoning levels and twenty commands with no prompt sent, and the app run
  shows the agent in the one picker with its capability description and one real answered turn
  attributed to it. The user's `~/.grok` sign-in is copied into the disposable home read-only by
  the fixture; no credential is read into Orvlet.
- **Codex and Claude without an ACP adapter (row 3236).** `codex` and `claude` list the ACP adapter
  first and the tool's own protocol second, so an installed Codex runs through `codex app-server`
  (JSON-RPC over stdio) and an installed Claude Code through `claude -p --input-format stream-json
  --output-format stream-json --permission-prompt-tool stdio` (approvals on the control channel). The
  tool uses its own login; Orvlet never reads its credentials. Approvals offer Allow once and Deny only
  and map to the tool's own accept/decline (`accept`/`decline`/`cancel`; `allow`/`deny`). Cancel is
  the tool's interrupt, then a stop after 10 s. A turn that fails on a subscription or rate limit
  shows the tool's own message (including a reset time when it reports one). Claude Code's free text ("5-hour limit
  reached ∙ resets 5pm") is kept as written; the older form with a Unix time after a bar ("…usage limit reached|1767225600")
  becomes "…usage limit reached. Resets Jan 1, 12:00 AM UTC." in this Mac's time zone (row 3107,
  `claude-limit-message.ts`; test `claude-limit-message.row3107.test.ts`; real app `external-agent-limit-notice.row3107.mjs`).
  That text reaches the user in the interrupted-turn banner: the turn-interruption host captures it from the
  failed turn into the snapshot state's `failureDetail` (`specs/interrupted-turns.md`, "External agent limit"),
  so the banner names the limit and its reset time instead of only the generic interrupted reason.
  Synthetic API error `assistant` frames (`is_api_error_message: true` or a top-level string `error` code)
  are never emitted as ordinary assistant text; their code and text are kept only as fallback detail for the
  ensuing error `result`. Billing, payment, organization, permission, quota, and rate-limit failures (for
  example `oauth_org_not_allowed` / `oauth_not_allowed_for_organization` or a past-due billing notice that
  suggests using an API key) surface as `agent_error` with Claude's actionable message rather than
  `auth_required`.
- **Muse Code** runs `muse serve` (its session protocol over stdio); **Pi** runs `pi --mode rpc`.
  Pi's tool permission is enforced by a small extension Orvlet writes into a private temporary
  folder and loads with `-e`: reads (`read`, `grep`, `find`, `ls`) run, every other tool asks the host
  through Pi's confirm dialog. Pi's other extension dialogs (`select`, `input`, `editor`, and a `confirm`
  that is not a permission request) are shown as a one-field question in the composer through the
  elicitation handler (row 3105); the answer goes back as `extension_ui_response`, and a declined or
  cancelled question is answered with `cancelled` / `confirmed: false`. Without the handler they are declined
  with a visible note (row 3115).
- **Pi catalog and options (row 3115).** After `get_state`, Orvlet reads `get_available_models` and
  `get_commands` (no model call). The task menu shows **Model** (`provider/id`, the running model always
  included, a custom `provider/id` accepted) and **Thinking level** (only the levels in the model's
  `thinkingLevelMap` that are not null, and none for a model without reasoning). A choice goes to Pi at once
  as `set_model` / `set_thinking_level`, is saved with the binding and sent again when Pi starts; a model
  change re-reads which levels exist. Pi skills (`skill:x`) are listed as `$x` in the composer's skill menu and
  a leading `$x` is sent as `/skill:x`; extension and prompt-template commands keep their names.
  **Folder trust:** Pi ignores a folder's own `.pi` files (extensions, skills, settings) until the folder is
  trusted. When the task's folder has a `.pi` entry, the first turn says so and the menu offers **Folder
  trust** (Ignore project files / Trust this folder); trusting restarts Pi with `--approve` and resumes the same
  session. Orvlet never passes `--approve` on its own; it passes `--no-approve` when the task ignores project files, overriding Pi’s previously saved trust. The notice is a **turn-level timeline notice** (marker
  `folderTrust`, event `external_agent_folder_trust`, live only, the same treatment as `resumeFallback` of row 3227): it is
  shown beside the turn, outside the collapsed "Worked for" group, and the agent turn keeps the persisted text of it. Safety
  and trust notices are never hidden by default. Pi's own session resume is unchanged
  (`--session-id`). A full-conversation fork uses Pi's native `clone`, reads the new session identity,
  then switches the live process back to the parent's native session file before returning the child id.
  The canonical V4 stable fork invokes the existing external-agent binding hook before child registration.
  An idle fork retaining the full active transcript uses the native clone; a running or historical
  fork copies the agent binding without its native id and uses the existing conversation handoff.
  The parent binding never changes. The mutating clone/reset command itself is inside failure containment: timeout, malformed response or failed reconciliation closes the owning process before it can accept another prompt. A successful clone verifies restoration of both parent identity and file.
  Rollback uses Pi's `new_session` to discard stale native context, saves its reported identity,
  and retains the existing kept-conversation handoff semantics (it does not claim an exact native tree rewind). Before publishing the new identity or accepting a prompt, the RPC owner reapplies its retained model/thinking selections, reads native state, verifies exact agreement, and refreshes the options projection. Failure closes the process and leaves the prior binding unchanged.
  For opted-in agents, both new and existing tasks carry the frozen composer mode in the existing
  validated submission command; agents that manage their own permissions continue to omit it.
  Mode-aware tool-hook approvals use the admitted turn’s permission mode (including its Plan override),
  not a stale runtime default or a later composer choice; the same mode reaches the permission broker.
  Pi remains the sole owner of native session files; Orvlet keeps only the existing binding identity.
  No credentials or native session contents are imported into a separate state store.
- **Muse catalog, fork and rollback (rows 3102, 3113).** After `session/start` or `session/resume`,
  Orvlet reads `model/list`; the task menu shows **Model** (every visible row, with the active or default
  row selected) and **Reasoning effort** only for tiers the selected row lists (an unknown variant set
  hides it). A choice goes to Muse at once as `session/setModel` / `session/setReasoningEffort`, re-reads
  the catalog after a model change, is saved with the binding and sent again when Muse starts. Muse's
  `session/fork` becomes the task's native fork (the new id is resumed for later turns); a rollback
  forgets the native id, closes the process and says Muse starts a fresh session.
- **Native session identity.** For every protocol the agent's own session id is stored in the
  binding's `acpSessionId` field (the name is historical) and saved through `onSessionReady` before the
  prompt, so a task resumes. A resume that fails starts a new session and says so.
- **Not kept.** Only ACP agents can be kept running after quit; a native-protocol agent is the task's
  own child process and ends with it.
- **Honesty.** A capability a protocol does not provide is absent, not imitated: no fork, rewind or
  sub-agent view is claimed unless the matrix (row 3234) says yes.

## Provider icons

The Agent menu, the task's agent chip and the Settings agent lists draw each provider's own brand
mark, using the same geometry the T3 Code provider picker draws.

- **Bundled, never fetched.** SVG path data lives in
  `packages/ui/src/components/ui/agentProviderMarks.ts` and ships in the bundle. A mark is never
  derived from a title or model name and no icon URL is requested at runtime, including the ACP
  registry's remote icons.
- **Source record.** `packages/ui/src/assets/provider-icons/agent-provider-icon-sources.json` names
  each brand, the T3 file and symbol it came from, the pinned T3 commit and T3's MIT license; the
  generated `THIRD-PARTY-NOTICES.md` carries the same commit and license text. Each mark remains
  the property of its brand.
- **No unrecorded artwork.** The app ships no logo image whose origin and license are not recorded
  in the repository. Antigravity's former raster mark was a base64 PNG inside T3's source with no
  record of where T3 obtained it, so it was removed; Antigravity (agent id `antigravity`, and the
  `agy` terminal agent) draws the neutral monogram tile described in
  [provider-neutral-models.md](provider-neutral-models.md#brand-marks-and-monograms). A mark that
  has no recorded source is never added back as a file, a data URL or redrawn geometry.
- **Theme.** A mark carries a light and a dark fill; `AgentProviderIcon` picks one with Orvlet's
  resolved theme, like the model-provider logos. Gradients, per-path fills and the evenodd hole are
  part of the mark.
- **Ids, not titles.** A mark is chosen by the agent id from the catalog (`claude-code`, `codex`,
  `opencode`, `cursor`, `grok`, `kiro`, `fx`, `muse`, `pi`, `antigravity`, `orvlet-acp`) or a
  documented alias (`claude`, `cursor-agent`, `muse-code`, `pi-acp`, …). Orvlet and Orvlet (ACP)
  draw the Orvlet mark.
- **Fallback.** An agent with no bundled mark (Gemini CLI, Goose, custom entries and registry
  agents outside the table) draws a generic agent icon. A row never borrows another brand's mark.
- **Accessibility.** The mark is decorative (`aria-hidden`); the agent's name in the row stays the
  accessible label and the picker trigger keeps its "Agent: <name>" name.

## Starting a task

- The composer of a new task has an **Agent** menu: **Orvlet** (default), then every catalog entry.
  An installed entry shows its resolved command; a missing one shows **Not installed** and its
  install hint, disabled. With the list unavailable (an older or remote Host without the service)
  the menu shows only Orvlet and says why.
- The model picker also lists installed harnesses under **External harnesses** (specs below), so a
  runtime can be chosen where models are chosen. Picking one makes the same draft choice as the
  Agent menu, in the chat's own folder; in an open task it sends `switchAgent` (`worktree: false`)
  after refusing while a turn runs. Every harness is listed (row 3226): one that cannot be used stays in the
  group with the reason (not installed with its install hint, turned off, blocked by an administrator, or
  Work offline for an agent that may reach the network), and one that can shows what it can do, read from its
  capability description. Choosing an unavailable one only shows the reason. The picker groups its AIs under **Local**
  (providers whose base URL is on this Mac), **Cloud** and **Installed agents** headings, in that order. The menu's
  **Next turn only** toggle (open tasks) makes the next model choice answer the task's next message only: the choice is
  kept in renderer memory (`nextTurnAiStore`), shown as a "Next turn: <model>" chip, sent with that message as
  `modelSelection` plus `modelExecution.selectionScope = "execution"` (the runtime does not write it into the task's
  configuration) and cleared when the send is accepted. A harness chosen in an open task switches the task, as before.
- Choosing an external agent shows **Use a separate worktree** (on by default) in the same menu,
  and hides the model picker and the permission-mode switch: neither applies to an external agent.
  The chip reads the agent's title.
- The choice is sent as `createSession.externalAgent = { id, worktree }` (v4 command, additive; `id`
  at most 40 characters). A draft
  prewarmed for the built-in agent is not reused for an external agent; the external task is
  created with its first input in the same command.
- The runtime validates the id on its machine (unknown or not installed: the command fails with
  "<Title> is not installed on this computer." and no session is kept).
- The agent choice resets to Orvlet after the task is created, like other one-task choices.

### Task status and scheduled reasoning effort (row 3305)

The sidebar renders **Starting session** while the owning thread reports `prewarming`. The
status belongs to the thread in its workspace and remote endpoint. It takes the place of the
ordinary working label, including its accessible text. During session spin-up / prewarming, the
sessions-index and task list projection expose backward-compatible optional fields: `providerBrand`
(the brand label/badge rendered beside the spin-up status) and `startupPhase` (real progress text
such as authentication or environment preparation, falling back cleanly to "Starting session"
when absent).

An agent mark requires the thread's authoritative agent identity. Authentication, tool loading and
waiting solely on subagents each require a corresponding runtime fact before the sidebar may show
that status. A child can run alongside its parent, so the sidebar needs an explicit parent wait fact:
`parkedOnSubagents: true` marks that the parent turn is parked waiting on active subagents, accompanied
by optional `activeSubagentCount` (> 0). In this state, the sidebar stops showing "Thinking" and shows
"Waiting on subagents" (or "Waiting on {N} subagents" when `activeSubagentCount > 0`). When these fields
are absent, existing records remain strictly backward-compatible.
The sessions-index projection (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/sessions-index-projection.ts`)
is the producer of the parent wait fact: it sets `parkedOnSubagents: true` and `activeSubagentCount` only while the
thread phase is `running` and the runtime's own `control.activeWorks` lists `foregroundSubagent` work, with the count of
those entries. Children running beside the parent, and settled threads, never set it.

The scheduled-task editor shows the reasoning effort advertised for its selected model. The
model-selection service validates the choice, and the automation repository retains it in
`modelSelection.options.reasoningLevel`. Automation and run reads expose the optional
`reasoningEffort` from that selection. Older selections with no effort leave it absent. The Host
uses the existing model-selection payload for dispatch and pins that selection to the run for
retries. The existing model-selection column remains the sole persisted source.

## Binding and persistence

- The binding is stored as a session entry of type `external_agent` (`session_entry`, data
  `{ version: 1, agentId, title, useWorktree, acpSessionId?, cwd?, worktree?: { path, branch,
  baseCommit } }`), written after the session is persisted at its first turn and updated when the
  ACP session id or worktree becomes known.
- Resuming the task (reopening it, restarting Orvlet) restores the binding from that entry. A task
  without the entry is an Orvlet task.
- The binding is only the current one. Every run and every agent's own session reference are kept
  beside it, in `ai_run` and `ai_session` entries (`specs/multi-ai-chat.md`), so a switch no longer
  loses an earlier agent's session id.
- The conversation snapshot's `config.externalAgent = { id, title, worktree? }` (additive, optional)
  tells the UI which agent runs the task. The task's conversation pane shows a chip with the agent's
  title (and the worktree branch when there is one) at its top, and approval titles name the agent
  ("Allow Claude Code to change a file?"). The composer of an external task
  shows the same chip read-only and hides the model and mode controls.

## Switching agents in a task

A task can change who carries out its next turns: from Orvlet to an external agent, from an
external agent back to Orvlet, or to another external agent. The conversation stays one task.

- **Where**: `/agent <id>` in the desktop composer (a desktop app command; the menu lists
  `/agent orvlet` and `/agent <id>` for every installed catalog entry except the current agent)
  switches the open task; nothing is sent to a model. The switched-to agent works in the task's
  own folder (`worktree: false`), where the earlier turns' changes are; a separate worktree would
  start from `HEAD` without them. The switch is refused while a turn is running
  ("Stop the running turn before switching agents.").
- **Command**: v4 `switchAgent { externalAgent: { id, worktree } | null }` (null is Orvlet). The
  runtime of the task (the single owner of the binding) validates the id on its machine exactly like
  `createSession.externalAgent` (unknown or not installed: the command fails, nothing changes),
  closes the previous agent process, and binds the new agent, or none.
- **Persistence**: the task's single `external_agent` session entry is rewritten: the new binding
  (no ACP session id yet), or, for Orvlet, the previous binding with `active: false`. A resumed task
  whose entry has `active: false` is an Orvlet task. The conversation snapshot's
  `config.externalAgent` follows (removed for Orvlet), so the chip, the model picker and the mode
  switch update.
- **Hand-over to an external agent**: an external agent has not seen the conversation. When the
  task already has messages, the first prompt after the switch starts with one text block:
  "Context handed over by Orvlet from this task so far (earlier messages, for reference only):"
  followed by the task's visible user and assistant text messages (no tool output, reasoning,
  attachments or system content), oldest first, each labelled "User:" or "Assistant:", keeping the
  most recent whole messages that fit in 12,000 characters (a message is never cut in the middle;
  older messages are left out whole, with a line saying how many), then the user's new message as
  its own block. A user message that is a shell command (`!` prefix) is handed over whole, or
  replaced whole by "a shell command containing a secret" (or "a shell command too long to show"). It is sent once;
  it lives only in the runtime's memory, so a restart between the switch and the next message
  sends the new message without it (the timeline is unchanged either way).
- **What the hand-over contains, and what it never contains.** Data path: the task's messages in
  the session store → the task's active branch, exactly as Orvlet's own model history is rebuilt
  (`activeSessionMessages` with the session's `revert`: a rewind's target, created message and kept
  message ids, and the branch cut) → the text described above → the privacy filter → the shared
  secret redaction → the external agent's first prompt over stdio. So:
  - messages removed by a rewind or cut off by a branch never reach the agent;
  - private shell messages (`!!` turns, shown to the user only) are left out like for any model
    (`modelVisibleMessages`, specs/composer-context-references.md);
  - every value the privacy filter replaced with a placeholder in this task's requests (the task's
    provider has the filter on) is replaced with the same placeholder (the filter's egress guard),
    so the agent sees `[EMAIL_1]` where the cloud model did;
  - authorization headers, bearer tokens, `key=value` secrets, private keys, credentials in URLs,
    well-known token shapes and home-folder paths are replaced (`redactSecretText`,
    `@orvlet/shared/secret-text-redaction`).
  The user's own new message is sent as typed, like any prompt to that agent.
  The privacy filter's mapping lives only in memory, so after a restart it is empty. Therefore,
  whenever any configured provider has the privacy filter turned on, the hand-over is also masked
  with the union of those providers' categories and terms (as if the external agent were a cloud
  endpoint), independent of the mapping: a value the filter would mask never reaches the agent in
  the hand-over, before or after a restart.
- **Returning to an earlier agent (row 3227)**: `switchAgent` to an agent that already carried out turns of this task
  looks up its `ai_session` reference (`specs/multi-ai-chat.md`). When it is an ACP session with a recorded
  `coveredThroughMessageId`, the new binding carries that session id and the runtime stores the covered message as
  `externalAgentResumeCovered` (memory only). The first prompt then holds only the visible messages after that one
  (header "Messages in this task since you were last active ..."), not the whole selection, and the timeline records a
  Handoff step saying so. If the agent cannot load the session, it starts a new one, says so, and receives the bounded
  selection instead (`runTurn.freshStartPrompt`). The notice is a turn-level timeline row (marker `resumeFallback`, event `external_agent_resume_fallback`, live only, kept outside the work group like an output-limit or images-offloaded notice) and the agent's turn text also keeps it as persisted italic text. If a rewind or fork removed the covered message from the task's
  branch, the saved session is dropped before the first prompt (`rollbackSession`) and the agent starts fresh with the
  bounded selection. Agents with no saved session, or one recorded before `coveredThroughMessageId` existed, get
  the normal hand-over.
- **Back to Orvlet**: the external agent's turns are already Orvlet messages of the task (its text
  and tool rows), so the built-in agent sees them as history. The task uses the model chosen in the
  composer. Orvlet's MCP servers are never started while an external agent carries out the task
  (the runtime's MCP startup is skipped, not marked done); the first Orvlet step after switching
  back starts them and the task's tool list is rebuilt, so the servers come back without reopening
  the task. The MCP adapter is created for every task; creating it starts no server.
- A worktree the external agent used stays where it is (the Git pane reviews it); Orvlet works in
  the task's project folder.

- Verification: `apps/orvlet-cli/packages/bootstrap/test/external-agent-switch.test.ts` (the real
  runtime with the fake ACP agent and a scripted model on 127.0.0.1: Orvlet turn → switch to the
  agent, whose first prompt carries the hand-over with the earlier messages and later prompts do not;
  a rewound message and a secret in an earlier message are not handed over
  → switch back to Orvlet, whose model request contains the agent's reply → resume keeps Orvlet;
  refusals for an unknown agent and during a running turn), `external-agent-switch-projection.test.ts`
  (config.externalAgent set and removed; the command payload) and `packages/ui/test/agentSwitchCommand.test.ts`.

## Tasks created on an external agent

The Host's task service can create a task whose agent is an installed external agent: `createTask`
takes `externalAgent: { agentId, useWorktree, nativeSessionId? }` and forwards it unchanged as
`createSession.externalAgent` (`packages/services/src/session/orvletTaskService.ts`,
`packages/services/src/orvlet-agent/orvletAgentService.ts`). The runtime advertises `externalAgents`
and is probed before the create; one that does not refuses instead of silently running the built-in
model, and the field is never dropped by the old-protocol compatibility retry. This is the creation
path a Room or Council seat and a delegated child task use (rows 3222, 3229); the seat eligibility
and child orchestration stay governed by `specs/multi-ai-chat.md`.

## Worktree

- With **Use a separate worktree** on, the first turn asks the Host that owns the workspace for a
  managed worktree through the existing `interaction/requestWorkflowWorktree` request
  (`specs/worktrees.md`), labelled `<agent title> task`. The Host validates that the workspace is this
  runtime's workspace (workspace identity rule `workspaceIdentity?.trim() || workspacePath`) and
  creates it from `HEAD` with `createdBy: "workflow"` (agent-requested isolation: no setup script, no
  `.worktreeinclude` copy). The agent's `cwd` is the worktree path.
- The worktree creation is shown in the timeline as a tool row ("Worktree") with the branch
  and path, or its error. The task stays in the project it was started from; the user reviews,
  applies or removes the worktree from the Git pane, as for workflow agents. Nothing is merged or
  removed automatically.
- A folder that is not a Git repository fails the first turn with the Host's message and "Turn off
  Use a separate worktree to run the agent in the folder itself." Without a Host worktree port (plain
  CLI) the turn fails instead of running unisolated.
- Later turns and resumed tasks reuse the recorded worktree. If its directory no longer exists the
  turn fails with "The worktree <path> was removed." and does not silently fall back to the project.
- With the option off, `cwd` is the workspace path.

## Process lifecycle

- One agent process per task, started at the task's first turn (or the first turn after it was
  stopped), with `cwd` as above, `detached: true` (its own process group) behind the parent-death
  watchdog (`@orvlet/shared/parent-death-watchdog`), so killing the runtime, the Host or Main leaves
  nothing behind. stdin/stdout carry ACP (newline-delimited JSON-RPC 2.0); stderr is drained and its
  last 4 KiB are kept in memory only for error messages.
- Environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_*`, `TERM`,
  `XDG_*`, `SSH_AUTH_SOCK`, proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`,
  lower case too), `NODE_EXTRA_CA_CERTS`, and the entry's `env` names. Nothing else from Orvlet's
  environment (in particular no `ORVLET_*` variable and no provider key Orvlet holds) is passed.
- The process ends (unless it is kept, below) when the task is closed, when the runtime shuts down,
  after the idle limit, and on a crash. Stopping ends the group with SIGTERM, then SIGKILL after 3 s.
- **Idle limits (row 3302).** The Local Host's workspace agent owns the live provider handle. Its
  ACP and native adapters close only that handle after two idle minutes when a session id and a
  native resume capability are both present. Use the live load-session capability for ACP and
  Cursor. Claude, Codex, Pi and Muse explicitly identify their native resume protocol on the driver.
  Unknown drivers without resume support use thirty minutes. Keep the task,
  transcript and binding. The next turn follows normal resume or bounded handoff rules. The general
  resident pool must not shorten the thirty-minute idle window. Explicit close, shutdown and memory
  pressure retain their existing lifecycle rules.
  A turn, options discovery or change, fork, rewind, restart or compact keeps the handle active.
  An external MCP app reading a resource or awaiting a decision and forwarding a tool call
  also keeps its current connection active. An explicit close still invalidates the app.
  Start the idle interval only when the last operation releases it. Invalidate the old deadline before
  new work and recheck its generation and handle before detaching. A late close may finish only on
  the original handle. The idle manager is shared code, with one owner per live adapter and no second
  task registry. Old callers keep their injected timeout override. No stored data changes.

### Keep external agents running after quit

Like a kept Orvlet Engine (`specs/persistent-provider-hosts.md`), an external agent can outlive the
Orvlet process that started it, so the next start attaches to the running agent instead of
starting it again (no new login, no new warm-up; the ACP session stays open).

- **Setting**: Settings → Local models → Keep running after quit → **Keep external agents running
  after quit** (beside the kept engine and End all) (`externalAgentsKeepRunning` in the desktop settings `{home}/.orvlet/v2/setting.json`,
  default off). Main's `installKeptEngineSupport` (`packages/desktop/src/main/providerHost/providerHostMain.ts`)
  tracks `externalAgentsKeepRunning` alongside `orvletEngineKeepRunning` via `KeepRunningSettings` and
  settings patches, exposing `keepExternalAgentsRunningOnQuit()`, `startExternalAgentKeeper(...)`, and
  `stopKeptExternalAgentsIfDisabled()`. The agent process also reads it when it starts an agent (`{home}` is
  `$ORVLET_DESKTOP_HOME_DIR`, else `$HOME`). Off: nothing below applies and the process lifecycle
  above is unchanged.
- **Agent keeper**: with the setting on, the agent process does not start the agent itself. It starts
  `orvlet external-agent __keeper` (this CLI again, as Node), detached in its own session; its
  process title is `Orvlet agent keeper`. The configuration (command, arguments, environment as
  above, `cwd`, attach token, idle time) is the first line on the keeper's stdin, never argv or the
  environment. The keeper itself gets a minimal environment (`PATH`, `HOME`, `USER`, `LOGNAME`,
  `TMPDIR`, `LANG` and `ELECTRON_RUN_AS_NODE` when set); the agent gets exactly the environment
  described above. The keeper starts the agent exactly as described above (own process group, behind
  the parent-death watchdog, so the agent dies with its keeper), and serves one private Unix socket.
  It owns no task state and never reads or changes files.
- **Folder and record**: `{home}/.orvlet/v2/run/agent-keepers/<key>/` (0700, owned by this user;
  anything else is refused), with `keeper.sock` (moved to a private folder in `$TMPDIR` when the
  path is too long for a socket) and `keeper.json` (0600, written atomically):
  `{ version: 1, kind: "external-agent", keeperPid, agentPid, socketPath, token, agentId, startedAt,
  idleMinutes, fingerprint }`, where `fingerprint` is the SHA-256 of the command, its arguments, the
  `cwd` and the configured part of the agent's environment: the catalog entry's own `env` names and
  values, not the variables Orvlet copies from its own environment (`PATH`, `HOME`, `TMPDIR`, proxy
  and locale variables change between launches and would make every restart look like a different
  agent). A record whose fingerprint does not match the agent Orvlet
  would start now (the command, the environment or the folder changed) is not reused: Orvlet ends
  that keeper (through its socket, else as an orphan below) and starts a new one. When the old
  record is still there after waiting for the shutdown, Orvlet ends that keeper for sure (as an
  orphan: SIGTERM, SIGKILL after 3 s, only when `ps` confirms it) before it starts the new one, so a
  task never has two keepers. `<key>` is the first 32 hex digits of SHA-256 over the task's workspace key
  (`workspaceIdentity?.trim() || workspacePath`), the task id and the agent id, so one task has at
  most one kept agent and a remote task is never confused with a local one on the same path. A
  record in an unsafe folder or with unsafe permissions is removed and never used. A record that does
  not validate (for example one written by an older Orvlet) but names a live `keeperPid` is ended
  as an orphan (the same `ps` check) before it is removed; otherwise it is only removed.
- **Attach**: the first line on the socket is `{ "type": "attach", "version": 1, "token": ... }`;
  the keeper compares the token in constant time and answers `{ "type": "attached", "agentPid" }` or
  closes. One client at a time: a second attach is refused with `busy`. After that the socket carries
  the agent's ACP lines both ways, unchanged. The keeper remembers the answer to the first
  `initialize` and answers a later client's `initialize` itself with it (the agent is initialized
  once per process). The keeper's own messages to the client (the agent exited, with its status and
  last output) are lines that start with the byte `0x01`; a line from the agent that starts with it
  is dropped, so the agent cannot pose as the keeper. While no client is attached, the agent's notifications are dropped and a
  request from the agent (for example `session/request_permission`) is answered with an error
  (`-32000`, "Orvlet is not attached"), so nothing is ever approved without the user; a turn cannot
  continue without Orvlet.
- **Detach instead of stop**: where the agent would be stopped because the task is closed, the
  runtime shuts down or the agent was idle for 10 minutes, the client cancels a running turn
  (`session/cancel`, then up to 3 s for the prompt to return) and closes its socket. The keeper keeps
  the agent and ends it and itself after **30 minutes** without a client (then removes its socket
  and record). A crash of the agent ends the keeper too. The next turn of the task (after a restart
  as well) finds the record, attaches with its token and resumes the ACP session with `session/load`
  as after any restart. When the attach fails for another reason than `busy`, Orvlet retries twice
  (after 200 ms and 1 s); if the keeper still does not answer, it ends that keeper as an orphan
  (below: SIGTERM only when `ps` confirms it is an agent keeper, SIGKILL after 3 s) before it starts a
  new one, so a task never has two agents. `busy` fails the turn ("Another Orvlet process is using
  this agent").
- **End all** (Settings → Orvlet Engine, the same button that ends kept engines) also ends every
  kept external agent: for each record it connects with the record's token and sends
  `{ "type": "shutdown" }`; the keeper ends the agent's process group (SIGTERM, then SIGKILL after
  3 s), removes its socket and record and exits. End all goes on to the other folders when one
  folder's lock cannot be taken in time (only a lock timeout counts as busy; that folder is left
  for the next End all). End all then reports, in its notice, how many kept agents are still
  running (a record whose keeper or agent is alive), so the user knows to try again.
- **Orphans are found and ended safely**: at End all and whenever an agent process looks for a
  record, every folder under `agent-keepers/` is checked. A keeper that answers is alive and ends
  itself after its idle time. A record whose keeper does not answer is an orphan: when `keeperPid`
  is alive **and** `ps` shows it is this record's keeper — its title is
  `Orvlet agent keeper <key>` with this folder's key. A keeper started by an older Orvlet shows the
  generic title `Orvlet agent keeper`; it is ended only when it is confirmed as this record's keeper
  another way: its socket answers the record's token, or `lsof` shows it holds the record's socket
  path. End all sends it SIGTERM (its exit ends the agent's group through the
  watchdog) and SIGKILL if it is still alive after 3 s; the agent's process group is then killed
  too, but only when `ps` shows, right before that kill as well as before the keeper was
  signalled, that `agentPid` is (still) that keeper's
  child. A PID that cannot be verified is never signalled. When the agent exits by itself, the keeper
  first writes the exit time into the record (`agentExitedAt`) and then ends what is left of the
  agent's process group one process at a time: only members of group `agentPid` whose start time
  lies between the agent's start and its exit (by `ps`, to the second, read with the fixed
  `ps` start-time environment and parsed as UTC) are signalled (SIGTERM,
  SIGKILL after 1 s). Once the agent is reaped the keeper never signals the whole group
  (`kill(-pid)`), because the group ID could then belong to a reused group. When End all finds the agent PID already gone, surviving members of group `agentPid` are
  killed only when the record has `agentExitedAt`: a member must have started (by `ps`, to the
  second) no earlier than `startedAt` (taken just before the spawn) and no later than
  `agentExitedAt` (a reused group can only start after that), and nothing is killed when a process
  with the agent's PID is alive again. Without `agentExitedAt` the sweep is skipped (uncertain).
- **One start at a time**: finding, ending and starting a task's keeper, and End all for that
  folder, happen under an exclusive lock file in its folder (the wait covers the worst case of a
  start: attach retries, a shutdown wait, an orphan end and a keeper start, about 25 s, so the lock
  waits up to 60 s; the lock folder itself is created with mode 0700, and missing parent folders
  are created as usual by the shared lock (the keeper folder is already private)), and a record is removed only when it is still the record that was read
  (same token), so a concurrent start never removes a newer keeper's record. Then the record (and a socket only
  when `lstat` says it is a socket) is removed. An agent whose keeper was killed with SIGKILL dies
  through the parent-death watchdog.
- Verification: `apps/orvlet-cli/packages/adapters/test/external-agent-keeper.test.ts` (the fake ACP
  agent through a real keeper: attach with a wrong token refused, a turn, detach, a second client
  attaches to the same agent PID and gets the cached `initialize`, requests from the agent while
  detached are refused, idle end, shutdown ends the process group, orphan records removed without
  signalling unverified PIDs) and `tests/external-agent-keepers-end-all.test.ts` (Main's End all ends
  kept agents).

## Protocol (client side)

- `initialize { protocolVersion: 2, clientCapabilities: { fs: { readTextFile: false,
  writeTextFile: false }, terminal: false }, clientInfo: { name: "orvlet", title: "Orvlet",
  version } }`, answered within 30 s. Orvlet offers the newest version it implements (2) and accepts the
  agent's answer when it is 1 or 2 (row 3094): a v1 agent behaves exactly as before, and a v2 agent's richer
  updates (configuration, compaction, terminal, usage) reach the timeline through the same mapping. Any
  other `protocolVersion` fails ("<Title> speaks ACP version N; Orvlet supports versions 1 and 2.").
- Orvlet does not advertise file system or terminal capabilities: an agent's file reads, writes and
  commands happen in its own process under its own rules, not in Orvlet's command sandbox.
  `fs/*`, `terminal/*` and any other agent-to-client request except `session/request_permission`,
  `elicitation/create` and the `x.ai/ask_user_question` question extension (row 3105, below) are
  answered with `-32601` (method not found).
- `authMethods` are never used and `authenticate` is never called. An `auth_required` error
  (`-32000`) or an initialize/new-session error mentioning authentication fails the turn with
  "<Title> needs you to sign in. Sign in with its own command line tool, then try again. Orvlet does
  not sign in for other agents."
- `session/new { cwd, mcpServers: [] }` for the first turn. Orvlet's MCP servers are not handed to
  the external agent. When the agent explicitly advertises ACP v1.35 `additionalDirectories` support
  (`agentCapabilities.sessionCapabilities.additionalDirectories` or
  `agentCapabilities.additionalDirectories: true`) and the task runs directly in the project folder
  (never a single-checkout worktree, whether newly requested via `useWorktree` or resumed with a
  stored `worktree`, `specs/multi-folder-projects.md`), Orvlet forwards the user's
  validated additional folders from `~/.orvlet/cli/project-folders.json` (resolved from
  `HOME`, `USERPROFILE`, or `homedir()`, keyed strictly by
  `workspaceIdentity?.trim() || workspacePath`, defaulting `readOnly: true`, validated through
  `parseAcpV135AdditionalDirectories`) on `session/new`, `session/load`, and explicit
  `session/set_additional_directories` updates; agents that do not advertise `additionalDirectories`
  never receive the field and refuse `setAdditionalDirectories`. A resumed task with a stored ACP session id uses `session/load` when the agent
  announced `loadSession`; the updates it replays are ignored (the history is already Orvlet's). If
  loading fails or is unsupported, a new ACP session is started and the timeline says so ("<Title>
  could not resume its previous session; it starts a new one with a bounded selection of the conversation."; row 3227).
- `session/prompt { sessionId, prompt }`: the user text (including any published document sidecar list) as a `text` block,
  resolved local documents from `document-text-extraction.md` as text path references, and images as
  `image` blocks only when the agent announced `promptCapabilities.image`, otherwise the turn fails
  before anything is sent ("<Title> does not accept images."). One prompt at a time per task; other
  input queues as usual (an external turn is not steerable).
- Stop sends `session/cancel { sessionId }`, answers every pending permission request with
  `{ outcome: { outcome: "cancelled" } }`, and waits up to 10 s for the prompt to return; after that
  the process is stopped. The turn ends as cancelled. Stop while the agent is still starting
  (`initialize`) or opening its session (`session/new`, `session/load`) stops the process at once
  and ends the turn as cancelled without waiting for those requests' timeouts.

### Agent questions, forms and URL access requests (row 3105)

The checked ACP v1 schema's standard `elicitation/create` request (form and URL modes) is the only
question/form/access request Orvlet answers for an external agent. Orvlet advertises
`clientCapabilities.elicitation = { form: {}, url: {} }` in `initialize` when its runtime supplies
an explicit-user-answer handler; an agent that sends a
mode Orvlet did not advertise, an unknown mode, a malformed schema or a request scoped to another
session receives `-32602` and nothing is shown.

- **Form mode** is converted to the same bounded form fields as an MCP elicitation
  (`specs/mcp-elicitation.md`, "Schema") and shown in the task's existing question panel
  (`userInput`) with the agent's title, message and fields. The agent's text is untrusted data, never
  instructions. **Submit** returns `{ action: "accept", content }` with values validated against
  the requested schema; **Decline** returns `decline`; **Dismiss** (including Escape) collapses the panel locally and sends nothing; the unanswered
  request can be reopened. Stopping the turn sends the protocol cancellation.
- **URL mode** uses the existing URL elicitation panel: Orvlet shows the agent's message and the
  validated HTTPS URL, opens it only after an explicit **Open link**, and returns `accept` only when
  the platform opener confirms. Decline sends `decline` without content; Dismiss sends nothing. `elicitation/complete` for an
  unknown or already-known ID is ignored; Orvlet never treats it as consent or as a completed flow.
- Only a `modify` broker result carrying the user's explicit action is an answer. Permission
  profiles, modes, Full access, the approval reviewer, an "always allow" rule and elapsed time never
  answer an elicitation. The request is not a tool approval and creates no permission rule.
- An elicitation belongs to the running prompt or interactive session load's ACP session. A request whose `sessionId` is not the
  active operation is refused, and a request after the operation settled is never answered by a stale
  answer. Duplicate delivery of the same JSON-RPC id is handled once. A stopped turn or closed connection cancels its live RPC without consent; an unanswered request remains pending in the
  runtime's interaction registry and is re-projected after a window reload or a Host reconnect.
- The answer is delivered to the originating agent only. The transcript keeps the ordinary prompt
  turn; form answers are not written to model context or logs. The pending request payload is retained
  in a bounded `runtime/acp_elicitation` session entry so its panel can be reconstructed. Window reload and Host
  transport reconnect preserve the live originating request. A dead agent connection cannot receive
  an old JSON-RPC response; cold runtime recovery requires the agent to reissue its request, and
  stale interaction IDs are refused.
- Every outgoing `elicitation/create` answer is validated against `acpElicitationResponseSchema`
  (`@orvlet/shared/dec2026-acp-v135`, row 3455) before writing to stdio, failing closed to `cancel`
  on schema failure. `requesterLabel` is always Orvlet's bound agent title (never untrusted wire text
  from the agent); `verifiedRequester` is `true` only when the active bound connection matches and
  the request did not claim a conflicting requester label, and `false` otherwise. `values` is
  populated only for form `accept` (never for URL mode, `decline`, or `cancel`). Peers that negotiate
  ACP v1.35 receive `_meta: { acpSchemaVersion: "1.35.0", elicitationResponse }` alongside standard
  `{ action, content? }`; v1.23 peers keep the exact `{ action, content? }` wire response.
- If an installed agent does not implement `elicitation/create`, Orvlet offers nothing and the
  capability is absent; no provider-specific extension method is invented or imitated.

#### Question extension method `x.ai/ask_user_question` (row 3105)

Question text is a literal wire key, including names such as `__proto__` or `constructor`.
Answer and annotation maps must preserve those names as ordinary own JSON properties; they must
never mutate an object prototype or silently omit an answer during serialization.

The question extension sets an explicit internal `askUserQuestion` presentation discriminator.
It is supplied by the adapter's recognized extension-method branch, never inferred from an
arbitrary agent schema. The discriminator follows the existing validated form, pending interaction
and durable recovery path. The normalized fields remain the single question and answer contract.
These extension questions render with the same `ElicitationDialog` as native AskUserQuestion;
standard ACP and MCP forms keep their existing form renderer. Choices accept only offered values,
option-less questions accept non-blank text, and answer files are unavailable for this protocol.
Dismiss only hides the local panel and provides Reopen; it does not resolve the interaction or
send a decline/cancel response. Recovery remains visible but cannot answer a dead peer before
reissue. Validation runs at command admission, before pending persistence is cleared, including
the non-blank text rule. An invalid answer remains pending and answerable.

Grok Build asks multiple-choice questions through the ACP extension request
`_x.ai/ask_user_question` (also accepted without the leading underscore, and with the params either
bare or wrapped as `{ method, params }`, the two shapes recorded from the provider). Handling is by
method name in the one generic ACP adapter, never by agent id, and only when the runtime installed
its explicit-user-answer handler (the same condition that advertises `elicitation`); otherwise the
method stays `-32601`. Orvlet advertises no extra capability or `_meta` for it.

- **Validation.** `sessionId` and `toolCallId` (1-256 characters) are required strings; `questions` is
  a 1-50 entry array of `{ id?, question, options: [{ label, description?, preview? }], multiSelect? }`
  with distinct question texts, distinct option labels per question and at most 100 options.
  `mode` is `default` or `plan`. Anything else is `-32602` and nothing is shown.
- **Same question path.** The request is converted to a form (`q1`, `q2`, ... fields: a required
  single choice, a required multiple choice with at least one item, or required text when a
  question offers no options) and then admitted exactly as an `elicitation/create` form: the same
  session/operation fencing, duplicate-RPC-id refusal, `AcpElicitation` interaction, persisted
  `runtime/acp_elicitation` entry, Dismiss-is-local panel and cold-recovery rules. Its correlation is
  the native `sessionId` plus `toolCallId`, so a provider that repeats the question on `session/load`
  supersedes the retained panel; the old interaction ID remains unanswerable.
- **Answers.** Submit returns `{ outcome: "accepted", answers: { "<question text>": ["<label>", ...] } }`
  with only labels the agent offered; a free-text answer to an option-less question is sent as
  `["Other"]` with `annotations: { "<question text>": { notes: "<text>" } }`. Decline, Stop and a
  closed turn send `{ outcome: "cancelled" }` (the extension's only non-answer acknowledgement, not an
  answer). Dismiss and Escape send nothing. An answer that does not match the offered labels is never
  forwarded as an answer (see admission below; a mismatch reaching the adapter sends `cancelled`).
- **Answer admission.** For every external-agent question (`AcpElicitation`, standard or extension),
  an accepted answer that fails the form's validation (or a URL consent carrying content) is
  refused by the interaction registry before delivery: `resolveInteraction` is a
  `proto.interactionPending` no-op, the panel stays answerable and nothing is sent to the agent.
  MCP server elicitations keep their existing behavior (`specs/mcp-elicitation.md`).
- **Out of scope.** `x.ai/exit_plan_mode` and other provider extensions keep `-32601`. Pi's RPC
  extension dialogs are not ACP; they reach the same question panel through the Pi driver (Pi section above).

#### Cold recovery and provider reissue boundary

The workspace runtime remains the single owner. On clean runtime shutdown or transport loss,
unanswered forms stay in the existing session-entry store. Projection recovery is derived data;
it never registers an old interaction ID as answerable. Recovered panels say they are waiting for
the agent to reissue and disable Submit/Open link/Decline. Dismiss and Escape remain local.
No answer values are persisted or silently replayed.

An explicit subsequent user turn follows normal CommandInbox admission, loads the saved native
session only when `loadSession` was advertised, and can receive fresh `elicitation/create`
requests during `session/load`. The current connection installs its handlers before sending load.
Reissue correlation uses the exact native session and tool-call ID, or the URL elicitation ID;
question text never establishes identity. Each request retains its connection generation and RPC
ID. A uniquely matching retained question from an older generation is superseded only after the
fresh pending record is saved. The fresh registry ID is the sole answer authority. Unscoped form
requests, ambiguous matches and changed native sessions retain the earlier question separately.
The existing load setup deadline pauses only while a nested question waits for human input
and resumes with its remaining time afterwards. No `session/prompt` is sent until load completes; no old RPC ID is sent to a replacement process.
An explicit Stop cancels the live RPC but retains an unanswered question for a possible future
provider reissue; an explicit Decline settles it. These requests never grant tool approvals.

This is conditional continuity, not a universal recovery guarantee: ACP at commit
`7ec5185c18ca928b48e457d2d8a163800be013c8` defines load/resume but no pending-question replay or
stable form elicitation ID. Providers must reissue on load (or a later prompt), repeating the
session/tool-call or URL identity to correlate a retained question. Providers that cannot load,
that do not reissue, or whose unscoped form lacks stable identity cannot deliver the old answer.
Their retained panel says so and accepts no stale answer. No provider-specific method, metadata
contract, automatic prompt replay or runtime keepalive is invented. Clean native window closure
still ends its Local Host/runtime according to the existing lifecycle; real Electron lifecycle
qualification remains separate from SQLite/runtime tests.

### Updates → timeline

For Antigravity, a completed `update_steps` tool call carrying a valid step list projects into the
existing ACP plan timeline. The connection first qualifies the update against its open session
and active prompt. Invalid or failed calls retain their ordinary tool representation. Antigravity
owns skill discovery and supplies availability through its native catalog.

Setup publishes options and commands together after it matches buffered notifications to the
returned session ID. A first snapshot can therefore include commands announced before the
`session/new` or `session/load` reply. Steering requires the current active prompt and a
negotiated extension. Acknowledgements count as delivery only while the originating prompt
still owns the turn.

Pi's prompt acknowledgement has a bounded setup timeout. Once admitted, an RPC turn remains
open through interim `agent_end` events and silent extension work until native `agent_settled`,
cancellation, or process exit. Cancellation while awaiting acknowledgement uses the same
bounded cancellation grace as an admitted turn.

| ACP `session/update` | Orvlet |
| --- | --- |
| `agent_message_chunk` (text) | streamed assistant text (`ModelStreaming` text deltas; persisted text part) |
| `agent_thought_chunk` (text) | streamed reasoning (reasoning deltas; persisted reasoning part) |
| `tool_call` | tool row (`ToolCallScheduled`, then `ToolCallStarted`), persisted tool part |
| `tool_call_update` | row updates; `completed` / `failed` → `ToolCallResult` with content |
| `plan` (or ACP v1.35 `session/plan_update` notification) | a `TodoWrite` row with the entries, which also updates the task's plan panel. `session/plan_update` is validated strictly with `acpPlanUpdateNotificationSchema`, fenced by open session, active prompt, and strictly increasing per-session `revision` (stale, duplicate, foreign-session, setup/replay, and malformed notifications are dropped); `failed` and `skipped` entries retain an explicit `[failed]` / `[skipped]` prefix and stay non-completed. Once a session accepts a versioned `session/plan_update`, redundant legacy `sessionUpdate: "plan"` updates on that session are ignored so dual-emitting peers do not duplicate rows or overwrite `failed`/`skipped` statuses; `rewind()` resets the per-session revision fence (and clears `openSessionId` on non-native fallback other than `turn_active`). |
| `usage_update` | context usage (`used` of `size`); never recorded as token usage |
| `session_info_update` (title) | notice row: "Session title: <title>" |
| `current_mode_update` | notice row: "Agent mode: <mode>" |
| `config_option_update` | notice row: "The agent updated its session settings." |
| `session_notice` (an ACP v2-style update) | notice row with its level (info, warning, error) |
| any update with `_meta.orvlet.notice` | notice row with that notice's level and text |
| `user_message_chunk`, `available_commands_update`, unknown | ignored |

### Session notices and context compaction

- A session notice is shown as its own row attributed to the agent ("_<Title> warning: …_"), never
  mixed into the answer text, and is persisted like any other timeline text so a cold resume shows
  it in place. The level is shown; an unknown level reads as info.
- The task menu has **Compact <Agent> context…** only while the task is bound to an external agent.
  It sends `session/compact { sessionId }` — an Orvlet ACP extension, because ACP v1 has no
  compaction request — and records the answer as a notice row. An agent that answers
  method-not-found (-32601) is reported as not supporting it, which is not a failure. The request is
  never sent to an agent that is not running (the notice asks for a message first), never during a
  turn, and never to an Orvlet task (the runtime refuses and points at `/compact`). Compaction is
  the agent's own operation: Orvlet does not summarize or truncate the agent's context itself.

- Token usage of a turn is only what the agent reports for the prompt (`usage` of the
  `session/prompt` result: input, output and total tokens). The context size of `usage_update` is
  not token usage; without reported tokens the turn's usage is unknown (no tokens recorded, nothing
  estimated).
- Every update is written even after an earlier write failed; each failure is logged and the first
  one fails the turn when it finishes, so a save failure is visible and never silently drops the
  rest of the turn.
- Non-text content blocks in message chunks are shown as a short placeholder ("[image]").
- Tool rows: kind `execute` with a command in `rawInput` → `Bash` row (the command, output text);
  `edit` with `diff` content → `Edit` row (`Write` for a new file) with a `file_diff` display computed
  from the old and new text; `read` with a location → `Read` row; anything else → a row named after
  the ACP kind (`Search`, `Fetch`, `Think`, `Move`, `Delete`, `Tool`) whose input is the ACP title,
  locations and raw input, and whose output is the text content. Tool ids are prefixed with the
  turn id so ids never collide across turns.
- A tool call that is still open when the prompt returns is completed as `error` ("<Title> did not
  report a result for this step."), or `cancelled` when the turn was stopped.
- Stop reasons: `end_turn` → completed; `cancelled` → cancelled; `max_tokens` → completed with a
  timeline notice; `max_turn_requests` → ended as "maximum turns"; `refusal` → error ("<Title>
  refused this request."). A JSON-RPC error on `session/prompt` fails the turn with the agent's
  message.

### Provider-reported child tasks (row 3103)

When an external agent reports subagent or task activity — ACP task/subagent tool kinds (`Agent`,
`Task`, `subagent`, `invoke_subagent`, `delegate_task`, `spawn_agent`, `kind: "task"`, or `_meta`
child/task metadata), native child session references or updates, nested Claude stream-json
`parent_tool_use_id` turns, Codex `app-server` collaboration/agent items, or batch launches
carrying multiple child entries — `ExternalAgentTimeline` records each child on the parent task's
own timeline as a read-only `Subagent` tool row.

- **Single runtime owner, no synthetic child task authority.** `AgentRuntime` owns child state
  through `ExternalAgentTimeline` on the parent session. External child records never create an
  Orvlet child session in `SessionStore`, never emit `SubagentSpawned` or `SubagentStopped`, never
  populate `snapshot.subagents`, and never synthesize a `childSessionId` during cold transcript
  hydration.
- **Claude prompt ownership.** Child IDs are admitted only by a parent tool launch in the current
  prompt generation. Unknown nested parents, prior-generation IDs, duplicate launches and updates
  that reopen terminal children are refused; delayed old activity cannot enter a later turn.
  Recognized but refused child launches cannot fall through to ordinary tool-call mapping.
- **Retained IDs and provider provenance.** Each serialized child record retains the provider's
  reported child identifier (`rawChildId`), any reported native child session/thread identifier
  (`nativeSessionId`), parent tool-call identifier (`parentToolCallId`), batch membership
  (`batchId`, `batchIndex`, `batchSize`), and provider provenance (`agentId`, `agentTitle`, `ai`).
- **Collapsible read-only child list under the parent task.** Consecutive external child rows in a
  parent turn group into one collapsible read-only child list pinned outside the collapsed work
  history so it stays visible under the parent task during streaming, after turn completion, and
  after cold reconnect. Expanding the list reveals collapsible per-child entries showing each
  child's role, prompt, ordered steps, and final result alongside retained provenance.
- **Incomplete, malformed, and stale records.** Missing fields are shown explicitly (`Role not
  reported`, `Not reported`, `No steps were reported`). A child still open when the parent turn
  ends without cancellation settles as `incomplete` with an explicit incomplete label rather than a
  guessed result; a cancelled parent turn settles open children as `cancelled`. Malformed child
  updates are ignored without crashing the parent turn, and stale updates arriving after a child
  reaches a terminal state (`completed`, `failed`, `incomplete`, `cancelled`) do not overwrite the
  settled record.
- **Messages go only to the parent.** Child entries expose no session link, composer, fork action,
  or edit action. Reported native IDs are display data, never routable Orvlet session IDs or
  subagent command targets. Existing command admission and permission checks remain authoritative.
- **Identity and missing data.** IDs are retained exactly, never truncated or inferred from text.
  Oversized or malformed IDs are rejected. Batch results join only on explicit IDs; anonymous
  batch entries are not assigned invented native IDs. A completed launch or wait tool does not
  imply child completion. Missing child status or final output stays explicitly incomplete.
- **ACP v1.35 subagent records (row 3455).** Direct `session/subagent_update` notifications and
  `session/update` payloads carrying ACP v1.35 subagent records (`subagentId` + `parentSessionId`)
  are validated strictly with `acpSubagentRecordSchema` and fenced to `parentSessionId === openSessionId`
  during an active prompt. Invalid or foreign-parent v1.35 records are dropped without falling through
  to permissive parsing; legacy `update.subagent` objects lacking `subagentId`/`parentSessionId`
  retain legacy extraction, and top-level v1.35 `session/update` envelopes strip only known
  envelope-only fields (`sessionUpdate`, `sessionId`, `result`, `output`, `content`, `_meta`) before
  strict validation. `waiting` maps to `pending`, `cancelled` settles terminally as `incomplete`
  (preserving the terminal-state fence), and parent `AgentRuntime` / `ExternalAgentTimeline` remains
  the sole read-only owner.
- **Replay and scope.** Records are additive tool-part data: no database migration or new session
  owner. Existing parent workspace identity, remote session, lease and run fencing apply. Cold
  hydration replays tool rows without synthesizing child sessions. Interrupted persisted running
  records must be labelled incomplete. Synthetic proofs do not qualify real provider protocols.

### Claude auto-compaction and idle return (row 3106)

- The supported native Claude transport is the installed CLI's `--autocompact <auto|tokens>` flag,
  not a fabricated control-channel request. The captured installed CLI help describes token
  thresholds from 100k through 1M; its stream-json `initialize` catalog reports `/autocompact` and
  `/compact` commands, plus models and other commands, but no cache lifetime or numeric setting.
  Orvlet therefore passes `--autocompact <tokens>` only for a validated explicit threshold. The
  per-agent **Auto-compact after** value is stored in `external-agents.json` and copied into a new
  external-agent binding's existing `selectedOptions` (`autoCompactAfter`, decimal token count);
  valid values are integers from 100,000 to 1,000,000 inclusive. An absent value leaves Claude's own
  default unchanged. The setting is available from the Claude catalog entry before the binary is
  installed. Existing task bindings keep their saved value; later Settings changes apply to new
  tasks only. Invalid values are rejected by Settings and by the native driver before launch.
- The Local Host owns each agent's persisted `idleCompactionMode` preference in
  `external-agents.json`; a new task copies the chosen mode into its binding so later preference
  changes do not rewrite existing task behavior. Modes are **when-you-return** (default),
  **before-cache-expires**, and **never**. Anthropic's prompt-caching documentation describes a
  five-minute ephemeral default for supported products; Claude Code's initialize catalog does not
  report a task-specific lifetime. Every relevant UI disclosure states that five minutes is a local
  heuristic and Orvlet cannot observe Claude's remote prompt cache.
- The task binding persists the last prompt timestamp, last turn end timestamp, and the prompt
  timestamp for which the user chose Keep or a supported Compact. The Local Host is the sole owner
  of these values and projects them through the session config. A new prompt replaces the previous
  prompt timestamp and clears the turn-end and handled timestamps; `lastTurnEndedAt` is recorded
  only when the turn completes normally (not when a turn throws an error, is cancelled, or is
  refused), so a failed or cancelled turn cannot arm the idle chip. Keep is an explicit task
  command; successful Compact records the same handled-for-prompt state. When Claude answers
  `/compact` with an explicit refusal or non-compaction message without a `compact_boundary` (such
  as `"Not enough messages to compact."`), Orvlet reports `{ supported: false }` with Claude's own
  reason instead of claiming compaction succeeded. A stale Keep command for a different prompt is
  refused. A failed or unsupported Compact does not dismiss the chip.
- **when-you-return**: while the task is idle, focusing the Orvlet window offers **Compact / Keep**
  only if at least five minutes have elapsed since the last turn ended. It is not polled into view
  while the window remains focused. A long-running turn cannot show the chip, and the idle timer
  starts at turn completion rather than prompt submission.
- **before-cache-expires**: while idle, the task header offers the same chip from 30 seconds before
  the five-minute heuristic boundary until that boundary, then removes it. A one-shot timer handles
  the start/end boundaries; the mode does not compact without the user's choice.
- **never** hides the return chip. The manual task-menu compaction action remains available.
- The UI only projects the persisted mode/timestamps and sends the existing task compaction command
  or the task-scoped Keep command. The Local Host service is the sole owner of agent preferences;
  the task binding is the sole owner of the per-task snapshot. Legacy bindings without a turn-end
  timestamp begin idle-chip timing on their next completed turn. No UI cache or second accepted
  queue becomes compaction state.
- Verification: focused mounted tests cover active-turn hiding, idle timing, each mode, Keep and
  Compact persistence across remount, and the captured CLI-help contract. Independent bounds tests
  cover 100,000 and 1,000,000. A real Claude model request is not needed to read the CLI flag/catalog,
  but provider-side cache retention remains unverified.

### Session options (rows 3095, 3096, 3191)

- After `session/new` or `session/load`, the agent's `configOptions` (select options such as reasoning
  effort or approval mode), `models` and `modes` become the task's **options**; `available_commands_update`
  becomes its **commands**. Both stay current: `config_option_update`, `current_mode_update` and
  `available_commands_update` are honoured between turns too.
- A choice is sent as `session/set_config_option`, or `session/set_model` / `session/set_mode` for the
  legacy lists. A value the agent did not list is refused before it is sent, except a custom model id for
  an agent that lists models (`allowCustom`). Options cannot be changed while a turn runs.
- **The task menu (row 3095).** Once the agent's session is open, the task shows a bar under its header with
  one control per reported option (model, mode, reasoning effort, approval mode, plan/build) and, for a model
  option that allows it, a "Custom model ID" field with **Use** for agents that hide their models. A choice
  runs the `setExternalAgentOption` task command (the task must be idle) and is saved with the binding at
  once. The core publishes the options and the saved choices to the task snapshot
  (`config.externalAgent.options` and `selectedOptions`) when the session opens and whenever the agent
  announces a change, so the bar follows the agent live; after a restart the saved choices are sent to the
  resumed agent again and shown. The `configOptions` the agent returns for one change never drop its legacy
  model and mode lists.
- **Load before the first message (row 3095).** An ACP agent task with no options yet shows **Load <agent>
  models and options** above the composer. For a draft it first creates the task (no worktree), then opens
  the agent's session with `session/new` (or `session/load` of a stored id) and no prompt, so no model call is
  made, and shows the menu. The first message uses that same agent process and session. A task that wants its
  own worktree gets its menu with the first message, because the folder does not exist yet. An agent that
  needs sign-in answers `session/new` with an authentication error, which is shown as the sign-in notice.
- The choice is kept in the binding (`selectedOptions`) and sent again when the session opens; an option
  the live session no longer offers is skipped with a visible note, never an error. The binding is saved
  at the next turn's session-ready and settlement saves.
- **Native protocols fill the same options from their own catalog** (row 3191): Codex from `model/list`
  (models that are not hidden; reasoning efforts only for the selected model, only the levels it lists; a
  custom model id is kept as chosen, without efforts), applied with the next `turn/start`. Claude Code from
  the `models` and `commands` of its control-channel `initialize` answer (effort only when the selected model
  `supportsEffort`, only its `supportedEffortLevels`); Claude reads model and effort when it starts, so a
  change restarts it with `--model`/`--effort` and `--resume` of the same native session. No model call is
  made to read a catalog.
- **Fast mode, thinking and context variants (row 3191).** Each control exists only when the catalog entry
  of the selected model reports it, and a custom model id has none of them. Codex: `speed` from the model's
  `serviceTiers` (the tool's own tier ids and names, plus "Standard"), sent as `serviceTier` with the next
  `turn/start`. Claude Code: `fast` (off/on) when the model has `supportsFastMode`, `thinking` (Adaptive,
  plus Off only when the model has `supportsThinkingOff`) when it has `supportsAdaptiveThinking` or
  `supportsThinkingOff`, and `context` when the catalog lists context variants of the selected model
  (entries whose value is `<model>[<size>]`, e.g. `sonnet[1m]`; the 2.1.319 catalog lists none, so none is
  shown). They are passed at start as `--settings {"fastMode":true}` / `{"alwaysThinkingEnabled":false}` (a
  change restarts the tool and resumes the same session, as for model and effort); the `initialize` answer's
  `fast_mode_state` shows the setting took effect. Choosing another model re-reads which controls it supports
  and drops a saved choice the new model does not offer.
- The interface is `ExternalAgentOptionDiscovery` (`sessionOptions`, `setSessionOption`,
  `subscribeSessionOptions`), implemented by the ACP adapter; other adapters and Multi-AI Chat's capability
  descriptions can implement it without ACP.
- **Version-keyed learned ACP model options cache (row 3305).** Many ACP agents report model-scoped
  options (such as `thought_level` / reasoning effort) only for the session's active model.
  `apps/orvlet-cli/packages/adapters/src/external-agent/acp-learned-model-options.ts` (wired alongside
  `acp-options-wire.ts`) persists learned per-model `ExternalAgentOption[]` descriptors atomically
  (`0600`) at `<cacheDir>/acp-model-options-<sha256(instanceKey)>.json`, bound to the SHA-256 hash of
  the agent's launch configuration (`agentId`, `command`, `args`, `source`, `distribution`) and the
  running binary's `initialize` `agentInfo.version` (`acpAgentVersionOf`). Cached disk entries remain
  inactive until `setVersion(version)` confirms an exact non-null `version` match; changing or
  upgrading the binary invalidates stale stored model options while preserving options learned live
  during the current run. Live session updates (`source: "live"`) replace cached entries, whereas
  discovery (`source: "discovered"`) only fills models not yet reported, prioritized by favorites,
  user model order, and catalog order (`acpModelsToDiscover`, `withLearnedModelOptions`). Verified by
  `apps/orvlet-cli/packages/adapters/test/acp-learned-model-options.row3305.test.ts`.
- **CLI `orvlet thread start --generate-title` (row 3305).** `apps/orvlet-cli/packages/cli/src/thread-command.ts`
  accepts `--generate-title` on `orvlet thread start` to derive and apply a concise thread title from
  `--message` (via `tasks.update` after `tasks.start`) while strictly preserving explicit `--title <text>`
  precedence whenever both flags are supplied and rejecting whitespace-only `--title` values locally.
  If title generation or the post-start `tasks.update` call fails or is declined, `thread start`
  falls back gracefully so the started task still succeeds (`apps/orvlet-cli/packages/cli/test/thread-command.test.ts`).
- **Composer commands and skills (row 3096).** The current commands stay bound to the task's external
  agent binding: non-`$` names appear in the `/` menu under the agent's title and `$` names appear in the
  `$` skill menu; choosing one inserts plain command text, never sends or executes anything. The runtime
  projects the list through `config.externalAgent.commands` in the conversation snapshot, fenced by the
  binding generation, so a same-agent-id replacement, a task switch, a reconnect or a stale notification
  cannot repopulate an older list. Ownership, event order, setup buffering and failure bounds are in
  `specs/external-agent-composer-commands-row3096.md`.

### Client terminals (row 3099)

- When the task's agent is started with a terminal host, `initialize` advertises `terminal: true`; without
  one it stays `false` and `terminal/*` is answered `-32601`, exactly as before.
- `terminal/create` first asks the user (Allow once / Deny, kind `execute`, titled with the full command
  line, arguments included); a denial is returned to the agent as an error. An approved command runs with a scrubbed
  environment (the host's base variables plus the agent's own `env`), only inside the task's folder (a
  `cwd` outside it is refused with `-32602`), through the task's sandbox wrapper, with
  at most 8 terminals and 256 KiB of kept output (the tail, `truncated: true`).
- `terminal/output`, `terminal/wait_for_exit` (exit code and signal), `terminal/kill` and
  `terminal/release` work on those terminals only. A new prompt starts with fresh terminals; ending the
  prompt or closing the session kills every command still running.
- **Opt-in (wired).** Settings → Coding agents → an ACP agent's card has **Let the agent run its commands through Orvlet**
  (`clientTerminals` in `external-agents.json`, off by default). When on, the next task of that agent starts with a terminal host
  (task folder as `cwd`, `PATH`, `HOME`, `USER`, `LANG`, `TERM`, `SHELL`, `TMPDIR` as the base environment); when off, `initialize`
  says `terminal: false` as before. Each command still asks first. Real app: `tests/fixtures/agent-terminal-real-app.row3099.mjs`.
- **Visible in the task (row 3099).** Every terminal command is a visible Bash row in the task timeline: the
  approval creates the row with the full command line, an approved command marks it running, and its exit
  completes it (or fails it) with the command's output and a final `[exit code N]` (or `[killed by signal S]`)
  line. A denied command fails its row with "The user denied this command. Nothing was run." and a sandbox
  refusal fails it with the refusal's reason; in both cases nothing ran. The terminal host reports these as
  ordinary tool-call updates on the running prompt (`onToolCall` in `acp-terminal.ts`, wired by
  `AcpTerminalRouter` to the prompt's handlers), so there is no second timeline path and the row is persisted
  like any other. Client terminals are non-interactive and bounded (no stdin, an output tail, an exit status),
  so they are not side-pane PTY tabs: a user-writable PTY could not report an exit status and would mix the
  user's shell with agent commands. The task's real sandbox wrapper is supplied
  (`external-agent-terminal-sandbox.ts`).

### Sign-in (row 3097)

- `authMethods` from `initialize` are listed. Sign in starts the agent only to run `authenticate
  { methodId }` and reports success **only after the agent answers**; Cancel aborts the wait and stops the
  agent. Credentials stay in the agent's own store: Orvlet stores none and never invents an account. An
  agent that answers any request with a sign-in message (an `auth` error code, or a message that says to
  log in or sign in) is reported as "needs you to sign in".
- `openAgentSignIn` (adapters) drives a task's agent; **Settings uses the Host's own sign-in manager**
  (`packages/services/src/external-agents/agentSignIn.ts`, which speaks the same two requests over the agent's stdio) so the
  Settings page needs no adapter package. The sign-in process starts with the same environment as a task of that
  agent: the allowed pass-through names, its instance home, its plain `envValues` and the sensitive values kept in
  the Host's credential store (row 3104). Each installed ACP agent's card has **Sign in** (`AgentSignInPanel.tsx`): it lists the
  agent's methods; a browser or device-code method (the default kind) shows the link and the short code the agent prints while
  it waits and waits for the user to open it; a `terminal` method shows its exact command line to run in an Orvlet terminal
  (the card never runs it); success is shown only after the agent answers `authenticate`; **Cancel** stops the wait and the
  agent; **Retry** starts the method again after a failure (the agent's own message is shown); **Sign out** calls the agent's
  `logout` only when it announced one (`agentCapabilities.auth.logout`), otherwise the card says to sign out with its own
  tool. ACP v1.35 `AuthMethodTerminal` entries (`acpAuthMethodTerminalSchema`: `methodId`, `displayName`,
  `command`, `args`, `supportsLogout`) are parsed in both the Host sign-in manager (`agentSignIn.ts`)
  and the CLI ACP client (`acp-wire.ts`, `acp-sign-in.ts`): terminal preparation always pins the
  executable to Orvlet's resolved catalog/config binary (allowing only a matching executable or a safe
  single subcommand token, and refusing arbitrary paths, shell syntax, or control characters in
  `methodId`, `displayName`, `command`, or `args` fail-closed). ACP v1.35 schema detection recognizes
  `acpSchemaVersion: "1.35.0"` on `agentCapabilities.schemaVersion`,
  `agentCapabilities._meta.acpSchemaVersion`, `_meta.acpSchemaVersion`, and `_meta.orvlet.acpSchemaVersion`.
  When `agentCapabilities.auth.logout` advertises ACP v1.35 logout (or a v1.35
  terminal method is active), `canSignOut` is advertised only when at least one parsed method supports
  logout (`supportsLogout !== false`), and Sign out validates and sends `auth/logout` (`acpAuthLogoutRequestSchema`,
  `{ methodId, revokeRemoteSession }`) while refusing methods declaring `supportsLogout: false` and
  respecting `AbortSignal` before sending (cleaning up abort listeners and late rejections); legacy
  v1.23 agents keep calling `logout` (including when `authMethods` is empty). Leaving the card stops the agent; a re-render of the card (a new API object) does not. Orvlet stores and logs no credential.
  Tests: `packages/services/test/agentSignIn.row3097.test.ts` and `packages/services/test/agentSignInV135.row3455.test.ts` (fake agent).

### Per-agent environment values (row 3104, partly built)

- A custom agent's edit form has an environment table (`AgentEnvTable.tsx`): name and value rows, a **Sensitive** box per row and a
  **Turned off** box for the entry (kept in the list; its task history stays). Plain values stay in `external-agents.json`
  (`envValues`). A Sensitive value is kept in the Host's credential store (`external-agent-env:<id>:<NAME>`), the file lists only
  the names (`sensitiveEnv`), the field is a password field, the stored value is never shown again (blank, "Stored; leave blank to keep")
  and is never logged. Rename moves it, turning Sensitive off or removing the agent deletes it; a Host with no credential store refuses
  a sensitive value instead of writing it to the file. Tests: `agentSensitiveEnv.row3104.test.ts`; real app:
  `tests/fixtures/agent-signin-settings.row3097.mjs` (second half).
- **Only that agent's process.** At each agent-runtime spawn the Host adds one hashed variable per stored sensitive value
  (`ORVLET_AGENT_SECRET_<hash of agent id and name>`, `agentSecretSpawnEnv`). The runtime captures them into memory at start and removes
  them from its own environment (`sanitizeOrvletRuntimeEnvInPlace`, also never restored by the tool-environment passthrough), so no Bash
  tool, MCP server or other agent inherits them; the agent launcher gives each value, under its own name, only to the process of the agent
  whose `sensitiveEnv` lists it. A changed value applies when the runtime next starts (restart the app or the project). Proof:
  `external-agent-sensitive-env.row3104.test.ts` (echo-env fake agent: the owner sees the value, another agent does not, the runtime
  environment does not hold it) and `tests/fixtures/agent-sensitive-env-real-app.row3104.mjs` (Settings → restart → task).

### Native sessions (row 3101, partly built)

- The Host lists an ACP agent's own sessions for a project with `session/list { cwd }` (`agentSessionList.ts`; paged, a
  malformed entry skipped, refused unless the agent announced `sessionCapabilities.list`). Nothing is sent to a model.
- A task bound to a native session is created with `externalAgent.nativeSessionId` (v4 `createSession`, protocol
  `externalAgent`, `ExternalAgentRequest`): the new binding starts with that `acpSessionId`, so the first turn resumes it with
  `session/load`. The Host remembers which task came from which native session per agent and project
  (`agent-session-imports.json`, `recordAgentSessionImport`), so importing it again opens the same task.
- Settings → Coding agents → an installed ACP agent's card has **List sessions in this project** (`AgentSessionsPanel.tsx`): the
  agent's own titles and times. **Import** prepares a new-task draft in that project bound to the native session (the draft carries
  `nativeSessionId`; the first message creates the task, which resumes that session) and the Host remembers the pair; an imported
  session then shows **Open task**. The agent's title is shown in the list only: Orvlet never writes it over a title the user set.
- Tests: `agentSessionList.row3101.test.ts`; real app `tests/fixtures/agent-sessions-import.row3101.mjs`. The Pi card (Pi does not speak ACP) has **List Pi sessions in this
  project** (`PiSessionsPanel.tsx`): it opens the conversation import wizard already set to Pi for this project (the Pi session folder
  `$PI_CODING_AGENT_DIR` or `~/.pi/agent/sessions`; preview, explicit confirmation, one task per session, the shared import ledger keeps a
  second import from duplicating it).

### Version and update (row 3116)

- A card's detected version comes from `<command> --version`, run once when the user opens the card (5 s
  limit); listing agents, starting Orvlet and starting a task run nothing.
- A built-in agent whose own tool has an update command (`claude update`, `codex update`, `opencode upgrade`,
  `agy update`, `cursor-agent update`, `grok update`, `pi update --self`) shows that exact command line.
  Update runs it only when the confirmation carries the identical command line; a failure shows the
  command's own output. There is no automatic check.

### Sign out (rows 3108, 3109, 3113)

- A named instance under **Custom** uses the same confirmation as a built-in card when the
  Host supplies a verified sign-out command. Changing the entry, command or availability
  dismisses the confirmation. Recheck the exact command in the Host at execution and
  refresh the catalog after success. See [account folders](multi-ai-chat.md).
- **Edit** on a named instance changes its display name, accent and disabled state only.
  Show its fixed id and integration. Preserve its login folder, environment, shared history,
  secrets and unknown settings. Under the configuration lock reject a stale integration,
  a removed instance and any attempt to replace an instance with a command or endpoint
  before changing credentials. An ordinary custom command still uses the full editor.
- A built-in agent whose own tool has a sign-out command (`claude auth logout`, `codex logout`,
  `cursor-agent logout`, `grok logout`, `muse logout`) shows **Sign out…** on its card (`signOutCommand`).
  Sign out runs only when the confirmation carries the identical command line, like Update; the tool forgets its
  own credentials, Orvlet stores none, and every task and its history stay. A failure shows the command's own
  output. An agent without such a command (Antigravity signs out in its own client) shows nothing; Orvlet never
  invents an account or a sign-out. `Disable` and `Remove` keep their meaning for custom entries (the entry
  stays listed as "Turned off in Settings." or is deleted; task history is untouched).
- **Turning a built-in agent off (row 3108).** A built-in agent's card also has **Turn off** / **Turn on**.
  Turning it off records its id in the top-level `disabledBuiltIns` list of `external-agents.json`
  (`parseExternalAgentDisabledBuiltIns`; unknown or custom ids are dropped). The catalog then carries the
  entry as `disabled`, so the Agent menu and the model picker list it as "Turned off in Settings." and it
  cannot start; its tasks and history stay. An instance of a turned-off integration stays as its card says
  (turning an instance off is its own `disabled`). Turning it on removes the id. Nothing is uninstalled and
  no credential is touched; a registry-installed or custom agent is still removed with **Remove**, which
  deletes its managed files and also keeps task history.
- **Antigravity (row 3108).** Antigravity is the built-in `agy acp` entry (or a user-set command path on a
  custom entry). Its Google sign-in is the agent's own, guided by the sign-in row (row 3097); Orvlet stores
  no Google credential. Models, thinking levels and other options are whatever the agent reports in its
  session options (rows 3095); nothing is listed before the agent reports it. Its skills reach the composer
  as the agent's own available commands (row 3096): Antigravity reads its skills folders itself and reports
  them over ACP, so Orvlet lists exactly what the running agent announces and never scans another tool's
  folders in its place. Attachments are sent per the negotiated prompt capabilities (image blocks only when
  the agent announced image support). Limits are shown only when the agent reports them. `agy` has no
  sign-out command, so its card has no **Sign out**; **Turn off** and (for a registry/custom copy) **Remove**
  are its runtime actions, and both keep thread history.
- **Antigravity depth: rewind, native goals, and Auto review (WS-2F).**
  - *Edit from here rewind:* when the user rewinds or edits an earlier prompt (`rollbackSession(target)`),
    ACP agents that advertise `sessionCapabilities.rewind` / `sessionCapabilities.rollback` (or
    `_meta.antigravity.rewind`) receive a bounded `session/rewind` request with `{ sessionId, checkpointId?,
    messageIndex?, targetMessageId? }`. Agents whose CLI version does not advertise or implement
    `session/rewind` (`-32601`) return a structured non-native fallback (`native: false`,
    `reasonCode: "rewind_unsupported"`) and rotate to a fresh native session carrying Orvlet's bounded kept-history
    handoff.
  - *Native goals:* ACP `session/update` notifications carrying `goal_started`, `goal_updated`,
    `goal_completed`, `goal_progress`, or `_meta.antigravity.goal` payloads are validated and projected into
    structured `{ type: "goal", goal: { event, goalId?, objective, status, rounds?, reason? } }` updates on
    Orvlet's timeline.
  - *Auto review forwarding:* when a session advertises an `autoReview` / `auto_review` config option
    (select or boolean) or an `auto` review mode (or `_meta.antigravity.autoReview`), Orvlet forwards the
    user's chosen `autoReview` option cleanly over `session/set_config_option`, `session/set_mode`, or
    `session/new._meta` without fabricating authentication, assuming signed-in state, or bypassing Orvlet's
    user approval prompts on `session/request_permission`.

### Administrator controls (rows 3124)

`managed-requirements.json` gains `allowedAgents` (external agent ids; empty allows none; fail-closed
requirements allow none), `allowedProviders` (stored, not yet enforced on model providers) and `agentPins`
(per agent id: absolute `command`, `args`, `env`). An agent outside `allowedAgents` is listed with
"Not allowed by your administrator.", cannot start a new task or a turn of an existing one, and its task
history is untouched. A pin replaces the user's command and adds its environment.

### Native sessions (rows 3101, 3102)

- **List.** For an agent that announced `sessionCapabilities.list`, `listAgentSessions` starts the agent only
  for the call, sends `session/list { cwd }`, follows `nextCursor` (at most 20 pages, 500 sessions), keeps
  `sessionId`, `cwd`, a non-empty `title` and `updatedAt`, and skips malformed entries. An agent without the
  capability is told so plainly. Importing a listed session into a task (bound to its native id, re-import
  opens the existing task, a title never overwrites the user's own) is the next step and needs the Host.
- **Fork.** `forkSession` sends `session/fork` for an agent that announced `sessionCapabilities.fork` and
  returns the new native id; otherwise `native: false` and the fork starts from a summary of the
  conversation.
- **Rollback.** ACP has no rollback method. `rollbackSession` forgets the native id; the next turn opens a
  fresh session and the message says the agent no longer remembers earlier turns.

### Per-agent environment, instances and turning an agent off (rows 3104, 3066)

- A custom entry may carry `envValues` (name → plain value, at most 32, never secrets: the file is plain
  text), `protocol` (default `acp`) and `disabled`. `envValues` are passed to that agent's process only,
  on top of the named pass-through variables; nothing else from Orvlet's environment is. An administrator's
  `agentPins.env` wins over both.
- A custom entry may carry an `accent` colour (`#rrggbb`). Its Settings card shows it as a small dot;
  an absent or invalid value is not shown and never replaces the provider's own mark (row 3104).
- A **second instance** of an installed tool is a custom entry with the same `command`, its own `protocol`
  and its own `envValues`: two Claude Code instances that differ only in `CLAUDE_CONFIG_DIR` share the
  binary and keep separate logins and model lists; `HOME` is never moved. (Switching an existing task only
  between instances with the same config folder, and masked secret values kept in the credential store,
  are not built yet.)
- `disabled` turns an entry off without deleting it: it is listed as "Turned off in Settings.", cannot
  start a new task or a turn, and its task history is untouched.

## Approvals

- `session/request_permission { toolCall, options }` becomes an Orvlet permission request for that
  tool row (`PermissionRequested` → the approval panel, notifications and the waiting indicator of
  `specs/tool-approvals.md`). The request always has `optionsPolicy: "no-always-allow"`: the panel
  offers **Allow once** and **Deny** only, without the written-feedback field (the agent can only
  receive allow or reject; the event carries `feedbackSupported: false`). Full access is never offered, no "always" rule is created,
  and the approval reviewer never answers it (the no-always-allow hard limit). Nothing is
  approved without the user's answer, whatever the task's permission mode.
- The panel says "Allow <Title> to …" with the same plain-English subjects (command, file, diff).
- **Allow once** selects the agent's `allow_once` option; **Deny** selects `reject_once`, else
  `reject_always`. When the agent offers no `allow_once` option, Allow is answered as `cancelled`
  and the row says "<Title> did not offer a one-time approval." A stop, a closed task or a crash
  answers `cancelled`. There is no timeout: the agent waits for the user.
- Orvlet's project rules, folder trust, command sandbox and Full access do not apply to what an
  external agent does on its own; Orvlet only answers the questions the agent asks.
- **Mode-aware answers (row 3098), opt-in per agent, off by default.** Settings → Coding agents has a
  "Follow the task's permission mode for approvals" switch on each agent (stored as `modeApprovals` in
  `external-agents.json`, read at every request). With it off, everything above holds: nothing is approved
  without the user's answer. With it on, the task's permission mode decides in the core
  (`modeAnswerFor`, `external-agent-permission.ts`): **Ask** and Plan ask; **Edit automatically** answers
  edit, delete and move requests itself; **Auto** and **Full access** answer every request itself; reads
  (read, search, think) never wait in any mode. Only a one-time allow is ever chosen on the user's behalf
  (never `allow_always`); a request that offers no one-time allow is always asked. Each approval made this
  way (not a read) is announced in the timeline ("<Title>: approved "<action>" automatically (<mode>)").
- **Agent options (row 3098).** When the agent sent an `allow_always` option, the request has
  `optionsPolicy: "agent-allow-always"` and the panel adds **Always allow (the agent keeps the rule)**;
  choosing it selects the agent's `allow_always` option, and Orvlet stores no rule. Without that option
  from the agent it is never shown, and mode answers never use it. **Deny** with written feedback: for an
  agent that accepts a reason with a denial (Claude Code's control channel), the request has
  `feedbackSupported: true` and the typed text is sent in the denial message; other agents keep the
  no-feedback panel.

## Errors

Every failure ends the turn with an error row naming the agent; nothing is retried silently.

- Command not found (exit 127 from the watchdog shell or `ENOENT`): "<Title> is not installed on
  this computer." plus the install hint.
- The process exits or closes stdout while a turn runs: "<Title> stopped unexpectedly (exit code N)."
  plus up to the last 800 characters of its stderr.
- `initialize` not answered in 30 s: "<Title> did not answer. It may not support the Agent Client
  Protocol."
- Invalid JSON lines from the agent are logged (length only) and ignored; a response to an unknown
  request id is ignored.

## Privacy

- Logs contain the agent id, pid, exit code and protocol method names, never prompt text, file
  contents, stderr, environment values or custom `env` values.
- stderr is kept only in memory and only its tail is shown in an error the user sees.

## Verification

### Native session identity before the first prompt

The workspace's agent runtime remains the sole owner of the task's durable `external_agent`
binding. After `session/new` or `session/load` succeeds, the ACP adapter calls the optional
`ExternalAgentPort.runTurn.onSessionReady(binding)` callback and awaits it before sending
`session/prompt`. The runtime always supplies this callback. It writes the native session ID and
working directory through the existing session store; no second binding store, schema migration,
authentication step or automatic prompt retry is introduced. Callers without this callback retain
the standalone port behavior and do not acquire a durability guarantee.

The callback validates the binding against the selected port and prepared directory. Before and
after the write it checks the same runtime session, store, active turn, selected port and branch
generation, and refuses cancellation or shutdown. A missing persistence capability or rejected
write fails the turn before the prompt. The original persistence cause remains available in the
error chain, without logging the binding or prompt. On a failed ready callback, the error-path
best-effort settlement save must not retry the write or overwrite a replacement owner.

The adapter checks the live connection and session again after the callback. Cancellation while
the write is in flight prevents the prompt once the write settles; it does not roll back an
already admitted store write. Runtime turn admission keeps an agent switch from overtaking that
write. Cancellation during ACP session setup closes the connection immediately, and a late
setup response cannot replace the saved identity or open session on a newer connection.

Acceptance uses the actual ACP adapter with a capturing connection and the actual runtime turn
entrypoint with a deferred session store: no prompt before the native ID write resolves, a rejected
write prevents the prompt without retry, cancellation and stale ownership prevent the prompt,
and a fresh adapter reconstructed from the saved binding calls `session/load` with that ID.
These source tests do not qualify hard-kill recovery, a third-party CLI, or a real desktop turn;
those gates require separate execution evidence.

- `apps/orvlet-cli/packages/adapters/test/external-agent-*.test.ts`: a fake ACP agent over real
  stdio (a Node script) covers initialize, session/new, streamed text/thought/tool/plan updates,
  permission allow and deny, cancel, a crash with a clear error, not-installed, `session/load` on
  resume, session notices, `session/compact` (supported and method-not-found), and no orphan process.
- `apps/orvlet-cli/packages/bootstrap/test/external-agent-app.test.ts` runs the real runtime over
  that agent: the notices reach the timeline and the store, and the compaction the task menu asks
  for arrives as `session/compact` on the open ACP session and is recorded as a notice.
  `external-agent-switch-projection.test.ts` validates the `compactExternalAgent` command payload
  and app call; `packages/ui/test/externalAgentCompactControl.test.ts` keeps same-path remote tasks
  apart and routes one request per task across split panes.
- `tests/fixtures/external-agent-compact.row2687.mjs` is the real-app proof: the source Electron
  app on a disposable profile with a scripted ACP agent shows the notices in the timeline, offers
  the task-menu entry, and shows the agent's compaction answer.
- `apps/orvlet-cli/packages/core/test/external-agent-turn.test.ts`: the runtime turn with a fake port
  produces the events and persisted parts above, approvals through the broker with Allow once/Deny
  only, stop and error outcomes.
- `packages/shared` / `packages/services` tests: catalog validation, detection (relative and empty
  `PATH` entries ignored, `packages/services/test/externalAgents.test.ts`), custom file read/write.
- `apps/orvlet-cli/packages/adapters/test/acp-v135-bindings.row3455.test.ts` and
  `packages/services/test/agentSignInV135.row3455.test.ts`: real stdio fake ACP v1.35 agents verify
  monotonic `session/plan_update` revision fencing, strict `acpSubagentRecordSchema` parent-session
  fencing and terminal status handling, `AuthMethodTerminal` safe executable pinning and `auth/logout`
  capability/method gating, verified-requester `acpElicitationResponseSchema` envelopes without
  URL/decline/cancel `values`, and capability-gated `additionalDirectories` forwarding.
- Real app: an isolated profile runs a task with `orvlet acp` (built CLI, local model) as the
  external agent in a worktree, approves one edit once and denies another; results are reported
  separately from unit tests.

## OpenCode's existing server (row 3114)

The built-in `opencode` entry keeps its `opencode acp` subprocess. Separately, Settings → Coding
agents → OpenCode may point Orvlet at an **already running** OpenCode HTTP server. This is not the
ACP path and does not replace it: ACP is a child process over stdio, while an existing server is a
user-owned HTTP endpoint that Orvlet contacts only for explicit settings actions and task turns.

- **No start, install or probe.** Orvlet never starts `opencode serve`, never installs or updates
  OpenCode for this feature, never watches the endpoint and never retries. Saving, testing and
  refreshing are explicit user actions, each one bounded request sequence, and the endpoint is not
  contacted while Settings merely opens or the app starts.
- **Mounted catalog consumers.** Successful server save, check, catalog refresh and removal
  notify the window's existing external-agent catalog listeners. Each consumer rereads its
  own Host's public catalog, so an already-mounted task pane sees the new configuration
  without remounting. The invalidation event carries no URL, password or catalog payload;
  rejected mutations send no success notification, and catalog reads never rebroadcast it.
- **Address and password.** The server URL must be an absolute `http:` or `https:` URL without
  embedded user information, a query or a fragment, at most 2048 characters; a trailing slash is
  ignored. The password is written only to the Host's OS-backed credential store under
  `opencode-server:<agent id>:<encoded origin>`, and `external-agents.json` stores only the URL,
  that opaque credential reference, the last checked version and its support line. The Settings
  field is write-only: it shows whether a password is saved and never reads it back. A URL change
  scopes a new credential to the new origin, so a saved password is never sent to a different host.
  Neither the password nor an `Authorization` header is logged, put in an error message or returned
  to the renderer.
- **Version detection and gate.** One explicit check sends
  `GET <base>/global/health` with HTTP Basic auth (user name `opencode`, OpenCode's default). A
  404/405 falls back to the 2.x server's `GET <base>/api/health` (2.0) and then
  `GET <base>/api/info` (2.1 and later).
  `{ healthy: true, version }` and `{ version }` are the only accepted version sources; a response
  without a string version is refused rather than guessed. The gate accepts **1.14.19 or later**:
  2.x is **Supported**, 1.x is **Limited support**, and an older or unparsable version is
  **Unsupported** and cannot be used. A 401/403 is reported as a wrong or missing password; a
  network error, redirect, timeout or malformed body is reported as a failed check. Redirects are
  refused so the Basic credential is never forwarded.
- **Plan mode.** OpenCode's built-in primary agents are `plan` and `build`. Orvlet's `plan` task
  mode maps to the `plan` agent; other modes use the selected primary agent, initially `build`. The mapping is resolved by the
  shared OpenCode server contract and shown on the card, and the refresh reads `/agent` so a server
  that does not offer `plan` is reported instead of silently using `build`.
- **Refresh on demand.** **Refresh models, commands and skills** reads, for 1.x,
  `/config/providers`, `/command`, `/skill` and `/agent`; for 2.x, `/api/provider`, `/api/model`, `/api/command`,
  `/api/skill` and `/api/agent`. The result shows provider, model, command, skill and agent counts.
  Current 2.x catalog responses are validated as `{ location, data }`; 1.x agents use their
  reported `name` as identity. Malformed responses fail rather than appearing empty. A failed refresh keeps the last successful catalog in memory and shows both the failure and the
  retained counts; it never replaces the previous catalog with a partial or empty one. The settings catalog
  is display data only: it does not silently add models, commands or skills to the composer, and it
  is not persisted as a second source of truth.
- **Execution selection.** With a server configured, the built-in OpenCode entry uses the Host's HTTP transport. Without a configured server it retains ACP. A saved HTTP binding never falls back to ACP. Choose a reported model in the task's options; no default model is invented. Plan overrides the selected agent with the declared `plan` agent; outside Plan, the selected primary agent is used (initially `build`). Text prompts, streamed text/reasoning/tools, one-time approvals and representable interactive forms are implemented. Images, external authentication forms, hidden or conditional fields, custom multiselect fields and native session branching/compaction remain explicitly unsupported. Actual upstream execution and packaged desktop acceptance remain separate verification gates.

### Existing-server task execution and ownership

The window Host owns authenticated HTTP and SSE connections. The CLI runtime uses a runtime-validated stdio interaction port; passwords never cross it. The existing ExternalAgentPort and turn owner continue to own task admission, persistence, permission decisions and timeline events. Main owns no task state. An explicit task turn opens a bounded connection; no startup probe, retry, auto-reconnect or server/model launch occurs.

The binding freezes the selected server URL at task creation, before any native session exists. Existing ACP bindings retain ACP when a server is later configured. The HTTP binding freezes server URL, protocol line, workspace key (`workspaceIdentity?.trim() || workspacePath`), directory, remote session ID and native session ID. Resume verifies all fields and the session directory before sending anything. A configured-origin change refuses resume. A disconnect fails the turn; an explicit later turn may reconnect to that exact binding, with no prompt replay. A transport handle is scoped to the originating runtime client, task and full workspace reference; stale callbacks and events are discarded. Session identity is durably admitted through onSessionReady before the prompt.

Version-specific routes and schemas follow pinned OpenCode 1.14.19 and 2.x primary source, never inferred aliases. Unsupported revisions fail explicitly. Model and agent choices come from the reported catalog. Plan selects the declared plan agent; an absent agent/model refuses the prompt. Session creation installs an ask-all permission ruleset so external tools cannot inherit an unreviewed allow policy. Approval replies use the existing runtime permission broker, allow once or reject only, never remember/always. Representable question/forms use the existing interactive form and permission broker. Unrepresentable question/forms are rejected with an explicit unsupported outcome; they are never automatically answered.

Requests refuse redirects, stay on the frozen origin, carry per-request deadlines and streaming byte limits, and use no hidden retry. SSE is subscribed before prompt submission. Events are filtered by native session and location, and prompt correlation prevents an earlier run's completion from finishing another turn. Cancellation interrupts only the frozen native session and closes its stream; no session deletion or file write is used for cleanup. Protocol errors and truncated streams fail visibly. Loopback HTTP/SSE fixtures drive the production resolver/adapter path without launching an actual agent or model. Real desktop, keychain and upstream runtime qualification remain separate gates.

### Task options before the first prompt (row3114 continuation)

An explicit `discoverExternalAgentOptions` task command refreshes the bound existing server's catalog without creating a native session or admitting a prompt. `setExternalAgentOption` chooses a reported model or primary agent through the same task command/service path. Both commands require the expected agent instance ID, an idle current task owner and the original workspace/server binding. The runtime persists a proposed binding before the adapter commits a choice; a failed save leaves the previous choice intact. Resume restores these runtime-owned choices before a prompt. Discovery is never triggered by startup, component mount, a timer or reconnect. The task header exposes an explicit Refresh options action and model/agent selectors; stale task responses cannot update another pane. The admitted input intent freezes Plan for a queued or immediate prompt; when no intent is supplied, the runtime execution state applies. Plan execution overrides the selected primary agent with the reported plan agent; unavailable choices are refused, without changing defaults or falling back.

The existing CommandInbox admits these configuration operations in its usual order. No parallel accepted queue is added. Discovery and option persistence recheck the same task/port/store/branch owner after awaits and refuse during active or reserved turn work. The desktop reads validated command results through the task service; no renderer imports the adapter, runtime or credentials.

The reverse stdio `next` deadline covers the Host's bounded 30-minute stream lifetime plus a small settlement allowance. Ordinary operations retain their shorter bounds. Cancellation/disconnect settles pending reverse requests and prevents stale results; expiry closes the Host stream and interrupts an active native session through the same frozen target. Neither boundary retries or replays a prompt.

For OpenCode 1.x, a `message.part.updated` declaration binds each part ID to its assistant message and immutable text/reasoning type. Subsequent `field: text` deltas use that declared type. Unknown part IDs are ignored with a bounded explicit notice until a full declaration arrives; content is never guessed to be an answer. Full updates emit only an unseen suffix, preventing delta/full duplication. Changed part identity/type and inconsistent full replacements fail explicitly. Interleaved reasoning and answer parts retain independent accumulated values.

Changing the task-options target releases its previous pending UI state. Returning to that target
must permit a new explicit discovery after the old response finishes. Generation checks still deny
stale results and prevent an old request from clearing a newer target's pending operation.

Changing the task-options target also releases pending draft creation. Returning after an old creation failure permits an explicit retry. Old creation completions cannot clear or report errors for a newer target or generation.

A delayed draft creation may retain its successfully created task, but promotion and pane navigation must recheck the originating component target and generation after command acceptance. Navigation or unmount cannot let an old completion select a task or alter the current draft.

### Public HTTP Plan control and frozen submission (row3114)

The existing task-options result may report an optional `execution` capability with transport
`opencode-http` and a boolean `planMode`. Only the runtime's HTTP adapter supplies this fact,
from its currently discovered exact `plan` agent with primary/all admission. It exposes no URL,
credential or native target. Missing metadata, ACP bindings and a missing/subagent-only Plan agent
keep the HTTP Plan control closed. A globally configured server never changes an existing binding.

SessionPane owns one target/generation-scoped task-options hook and shares its result with the
options view and composer. Explicit discovery remains the only catalog read. For a positively
reported HTTP Plan task, the existing mode control offers only Code and Plan; it changes the
local Plan draft without changing the selected upstream model/primary agent or Orvlet permissions.
Task changes and stale responses cannot transfer this capability. External binding presence,
not model-switch capability, keeps native model/permission controls hidden after the first turn.

An external submission freezes mode and Plan intent without requiring or inventing an Orvlet
provider model. It uses the existing CommandInbox send path and immutable input intent. Plan on
selects the reported upstream plan agent; Plan off restores the selected primary agent. Later
local draft changes cannot alter queued input. Runtime catalog validation remains authoritative
if the reported Plan agent disappears before admission; there is no fallback or prompt replay.

The dedicated external-agent send helper preserves ACP's model/mode-free payload. For a task
whose current target-scoped options positively identify OpenCode HTTP, SessionPane captures
the already-frozen submission before its configuration barrier and forwards only `planEnabled`.
The helper includes that explicit boolean in the existing send command. Plan off is explicit;
missing HTTP metadata leaves ACP payloads unchanged. Task binding, rather than changing
model-switch capability, selects the external send path after the first turn. No provider model
or permission-mode choice is invented or changed by this forwarding.

### Immutable text-only role

A task created for a Room/Compare/Council participant may narrow its external binding to
`executionRole: "text-only"`. Only a protocol enforcing denial before every tool execution may
accept it. Pi RPC loads the dedicated deny-all pre-tool extension, ignores saved trust choices,
and never resumes an existing native session. Normal Pi launch and permission modes are unchanged.
The role is persisted, immutable across restart, and refuses agent/model switches.

### OpenCode native goals, background jobs, and connected-server usage limits (WS-2F)

When connected to an OpenCode 2.x (or compatible) HTTP server:

- **Native goals and todo checklists:** `session.goal.*` / `goal.updated` SSE events project into
  structured `goal` updates (`goal_started`, `goal_updated`, `goal_completed`) with bounded objective,
  status, round count, and optional reason. Native `session.todo.updated` / `todo.updated` events and
  structured `todowrite` / `TodoWrite` tool payloads project into `plan` (`TodoWrite`) updates.
- **Background shell and image job tracking:** `shell.*` / `session.shell.*` background shell events and
  `image.job.*` / `session.image_job.*` image generation job events project into structured
  `background_job` telemetry (`jobId`, `kind: "shell" | "image"`, `status`, bounded `command` /
  `outputPath` / `previewPath` / `model` / `exitCode` / `detail`). Raw base64 image blobs are never copied
  into job metadata.
- **Connected-server usage and rate limits:** on explicit `connect` (2.x servers) or `usageLimits`
  transport calls, the Host reads `GET <server>/api/experimental/usage/limits?location[directory]=<dir>`
  with the same Basic Auth, `redirect: "manual"`, bounded response cap, and 5 s timeout. A `404`/`405`/HTML
  reply is treated cleanly as unsupported (no error, no retry); `data: null` reports an unauthenticated
  OpenCode Console workspace honestly (`available: false`, `reason: "unauthenticated"`). Valid Go rolling,
  weekly, and monthly meters and Console spend budgets are parsed into bounded `OpenCodeServerUsageLimits`
  snapshots and projected through `{ type: "usage_limits", limits }` without fabricating quotas or billing.
- **Verification:** `apps/orvlet-cli/packages/adapters/test/external-agent-depth.ws2f.test.ts` and
  `packages/services/test/opencodeServer.row3114.test.ts`.
