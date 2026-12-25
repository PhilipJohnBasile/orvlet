# Orvlet settings, commands and shortcuts reference (part 4)

## User-owned MCP connection presets — Using and deleting a preset

Source: specs/mcp-presets.md § Using and deleting a preset

- **Use** opens the existing new-server form prefilled from the preset (the same path as an MCP
  Registry or Bonjour draft). It lists the values the user still has to enter (`secretInputs`). Nothing
  is saved, started or connected until the user reviews the form and presses **Save**; the saved server
  is an ordinary user or project MCP server.
- A URL server created from a preset that has no fixed `Authorization` header, or that has OAuth
  settings, is saved with `oauth: { "type": "authorization_code", …, "signInConsent": "ask" }` (see
  below). The form keeps this in its OAuth field (visible in JSON mode), and the note above the form says
  that Orvlet will ask before any sign-in.
- The rule is applied again to the configuration that **Save** actually writes
  (`withMcpPresetSignInConsent` in `packages/shared/src/mcp-presets.ts`, called by Settings → MCP for a
  new server opened from a preset), because the user may have changed the form: a URL server without a
  fixed `Authorization` header and without OAuth settings (for example after removing the header that
  was left out as a secret, to sign in with OAuth instead), with authorization-code settings whose
  `signInConsent` is missing or unrecognized, or with OAuth settings the agent cannot use (which it
  drops, so its default sign-in would run) is saved with `signInConsent: "ask"`. A `"allowed"` the user
  typed in JSON mode, client-credentials settings, a kept `Authorization` header and command servers
  are saved a …

## User-owned MCP connection presets — OAuth sign-in consent

Source: specs/mcp-presets.md § OAuth sign-in consent

Settings → MCP shows **Allow sign-in** on a server reporting `oauth_consent_required` whose
authorization-code settings carry a consent other than `"allowed"` (read like the agent reads it, so a
hand-typed `"Ask"` also offers it). It asks for
confirmation (naming the server URL and what will happen), saves `signInConsent: "allowed"` through the
acknowledged MCP settings write, and refreshes that server's status, which then shows **Open
authorization**. A failed write changes nothing and is shown as an error. `orvlet mcp login <name>` is an
explicit sign-in command: it counts as consent for that run only and does not change the file.

## User-owned MCP connection presets — Verification

Source: specs/mcp-presets.md § Verification

- `tests/mcp-presets.test.ts`: parsing both formats, rejection reasons, secret removal (including the
  probe of header arguments, URLs in arguments, `docker -e NAME=value`, database connection strings,
  URL fragments, credential headers without a well-known name and bare access tokens, both in the
  parse result and in the Host store's file), ignored fields, consent never imported, loopback-only
  `http`, name normalization, draft mapping with `signInConsent: "ask"`, the consent rule applied to
  the saved configuration (`withMcpPresetSignInConsent`); the Host store's staged review,
  selected-only save, idempotent ids, expired-review refusal, delete, unreadable-file preservation,
  and a cold restart through the default `{dataRoot}/mcp-presets/presets.json` (no path passed) with a
  new service instance that lists the same presets and origins with no fetch and no MCP server
  configuration written.
- `tests/mcp-oauth-sign-in-consent.test.ts`: against the local OAuth MCP fixture, `signInConsent: "ask"`
  stops before discovery, registration and authorization (`oauth_consent_required`, no
  `/.well-known`, `/register`, `/authorize` or `/token` request, nothing written to the sign-in store,
  and a message that names both `orvlet mcp login <name>` and Settings → MCP);
  `"allowed"` signs in; a stored sign-in still works under `"ask"` and a revoked one asks again; the
  protocol and CLI schemas accept only `"ask"` and `"allowed"`, and the desktop conversion reads any
  other v …

## User-owned MCP connection presets — Adding a preset from chat (row 2618)

Source: specs/mcp-presets.md § Adding a preset from chat (row 2618)

- The window looks the name up in the local Host's saved presets (`listMcpPresets`). An unknown name
  fails with the list of saved names; a remote workspace fails because presets belong to this Mac.
- On a match it opens Settings → MCP with the same prefilled new-server form as **Use** in the
  presets dialog (`mcpPresetToServerDraft`, sign-in consent rule unchanged). Saving that form is the
  one confirmed step that adds the server (enabled, like any new server); the user enters any secret in
  the form, where it is stored through the credential store like every MCP secret.
- The tool result says the form was opened and that nothing is installed until the user confirms.
- Verified by `tests/app-control-contract.test.ts`, `packages/ui/test/appControlCommands.test.ts`,
  `packages/services/test/appControlHost.test.ts`, `apps/orvlet-cli/packages/core/test/app-control-tools.test.ts`.

## MCP resources, resource templates and roots — Inspector

Source: specs/mcp-resources.md § Inspector

Settings → MCP → **Inspect** lists a connected server's resources and resource templates next to
its tools and prompts, and runs one tool call by hand under the project's rules
(`specs/mcp-server-mode.md`, "Part 2: MCP tool inspector"). It reads from the Host's MCP status
process and never starts a connection.

## Sandboxed MCP servers and plugin hooks — Stdio MCP servers

Source: specs/mcp-sandbox.md § Stdio MCP servers

- `mode`: `read-only` (writes only to temporary folders) or `workspace-write` (also the project
    folder, its Git directories and the tool caches, exactly as for Bash).
  - `network`: `off` (default; no sockets at all, including loopback and Unix sockets) or `on`. The
    allowlist proxy is not offered to MCP servers.
  - `writableFolders`: up to 16 absolute folders the server may also write, in either mode (the
    per-server grants). In Read only, a folder inside the project stays protected.
  - Absent `sandbox`: on macOS, third-party stdio MCP servers still run under Orvlet's deny-only
    Seatbelt private-state guard (`buildPrivateStateSeatbeltProfile`, plus the workspace's `denyRead`
    rules when configured, resolved by workspace identity `workspaceIdentity?.trim() || workspacePath`,
    and offline network rules while Work offline is active), blocking access to `~/.orvlet`
    credentials, sandbox settings, terminal-host tokens/sockets (`$TMPDIR/orvlet-th-*`), kept
    provider-host and agent-keeper records/sockets (`run/provider-hosts`, `$TMPDIR/orvlet-provider-*`,
    `v2/run/agent-keepers`, `$TMPDIR/orvlet-agent-*`), plugin route tokens (`v2/run/plugin-routes`),
    Apple Foundation Models bridge state files (`foundation-models-bridge-*.json`), sensitive
    desktop `userData`/`sessionData` browser cookies and storage (`Cookies*`, `Network/`,
    `Partitions/`, `Local Storage/`, `Session Storage/`, `IndexedDB/`, `chrome-for-orvlet/`),
    denied project files, an …

## Orvlet as an MCP server, and the MCP tool inspector

Source: specs/mcp-server-mode.md § Orvlet as an MCP server, and the MCP tool inspector

1. **`orvlet mcp serve`**: other apps on this Mac (Claude Desktop, Cursor, any MCP client) register
   Orvlet as a stdio MCP server and use a small, curated set of Orvlet capabilities: start a task,
   follow it, read what happened, list models, and (when available) search knowledge.
2. **MCP tool inspector**: in Settings → MCP, look at what a configured server offers (tools,
   resources, prompts, with their schemas) and run one tool call by hand.

Neither adds a network listener. (The OAuth-protected `/mcp` route on the remote-control listener, `specs/remote-mcp-oauth.md`, reuses this bridge in process for read-only tools.) The bridge is a Unix domain socket in a private folder; the
inspector talks to servers the user already configured, from the agent process that already
connects them.

## Orvlet as an MCP server, and the MCP tool inspector — The switch

Source: specs/mcp-server-mode.md § The switch

Settings → MCP → **Use Orvlet from other apps**:

## Orvlet as an MCP server, and the MCP tool inspector — Bridge methods

Source: specs/mcp-server-mode.md § Bridge methods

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
  (`MCP_BRIDGE_MAX_USAGE_PROVIDERS`) exactly as the providers reported them — windows, reset times  …

## Orvlet as an MCP server, and the MCP tool inspector — MCP tools (what the client sees)

Source: specs/mcp-server-mode.md § MCP tools (what the client sees)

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
| `update_project …

## Orvlet as an MCP server, and the MCP tool inspector — Failure semantics

Source: specs/mcp-server-mode.md § Failure semantics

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

## Orvlet as an MCP server, and the MCP tool inspector — Part 2: MCP tool inspector

Source: specs/mcp-server-mode.md § Part 2: MCP tool inspector

Settings → MCP → a server row → **Inspect** (connected servers only) opens a panel with:

## Orvlet as an MCP server, and the MCP tool inspector — Approval

Source: specs/mcp-server-mode.md § Approval

- A project **deny** rule for the tool refuses the call, with the rule's reason when it has one
  ("Denied by your rule: …"). This is decided in the agent, not the renderer.
- An **allow** rule runs it.
- Otherwise it **asks**: the agent answers `confirm` with the same plain-English title the
  permission panel uses ("Use “tool” from server?"), the panel shows a confirmation with **Run
  once** and **Cancel**, and only a confirmed request (`confirmed: true`) runs. There is no
  "always" choice here; rules are managed in Settings → Command sandbox → Permission rules.
- When the rules cannot be read the call is not run.
- The call is logged (server, tool, outcome, duration; never the arguments or the result).

## Orvlet as an MCP server, and the MCP tool inspector — Per-item queue operations (`edit_task_queue_item`, `reorder_task_queue_item`, `promote_task_queue_item_to_steer`)

Source: specs/mcp-server-mode.md § Per-item queue operations (`edit_task_queue_item`, `reorder_task_queue_item`, `promote_task_queue_item_to_steer`)

- Extends `tasks.queue` while preserving `list` and `drain` unchanged. Each mutating per-item action (`edit`, `reorder`, `promote_to_steer`) resolves the task window in Main, counts toward the shared pending-confirmation limit, and requires explicit confirmation on a native Main sheet naming the exact change before relaying to the task's window.
- In the window, `runTaskQueueControl` checks the live V4 snapshot first and fails cleanly with `refused` when `queueItemId` (or `beforeQueueItemId` on `reorder`) is missing or no longer `queued`, when `edit` or `promote_to_steer` targets a `/compact` maintenance item, or when `promote_to_steer` targets an already-admitted guide.
- Validated actions dispatch the existing CAS V4 commands (`editQueueItem` preserving attachments, `reorderQueueItem`, and `sendQueuedNow` with `sendNowMode: "join"`) with `baseRevision` and wait for the same 15-second live projection revision barrier before returning.

## MCP stateless profile (row 1963) — SDK 2.4.0 & full MCP 2.x conformance (2026-12-02)

Source: specs/mcp-stateless-profile.md § SDK 2.4.0 & full MCP 2.x conformance (2026-12-02)

- **SDK baseline (`2.4.0`).** All Orvlet MCP packages (`@orvlet/services`, `@orvlet/adapters`,
  `@orvlet/cli`, `@orvlet/node-repl-host`) use `@modelcontextprotocol/{core,client,server}@2.4.0`,
  incorporating upstream fixes for CVE-2026-104850 (OAuth credential issuer binding),
  CVE-2026-111770 (stateless cross-client response isolation), CVE-2026-111768 (`maxToolInputElements`
  input-size DoS guard), and CVE-2026-111771 (bearer resource audience validation).
- **Server-side MCP `2026-07-28` parity.** Every Orvlet MCP server (`orvlet mcp serve`,
  `node-repl-host`, remote HTTPS `/mcp`, and Game Studio `mcpStdioServer.ts`) speaks MCP
  `2026-07-28` (stateless `server/discover`, `resultType: "complete"`, `ttlMs` + `cacheScope: "private"`
  list cache hints, `-32022` `UnsupportedProtocolVersionError` with `supportedVersions` on unknown
  protocol versions, and `maxToolInputElements = 10_000` argument-element DoS caps on `tools/call`)
  while preserving backward compatibility with legacy `initialize` clients.
- **Extensions.** Client capabilities advertise `io.modelcontextprotocol/ui`,
  `io.modelcontextprotocol/tasks`, and `io.modelcontextprotocol/skills` (`specs/mcp-skills-extension.md`).

## MCP tool definition changes between sessions (row 1997) — Re-approval in the app and persistence (2026-10-31)

Source: specs/mcp-tool-definition-changes.md § Re-approval in the app and persistence (2026-10-31)

- **Persistence across sessions.** Both places that create MCP adapters pass
  `definitionLedgerPath = <cli storage root>/mcp-definition-ledger.json`: the session runtime
  (`app-runtime-port-construction.ts`) and the Settings/status process's connection pool
  (`orvlet-protocol-entrypoint.ts`). They share one file, so a baseline recorded by a session is the
  baseline Settings compares with, and an approval made in Settings is the baseline the next session
  sees. The file is read on every check and written atomically, so no adapter keeps a stale copy. A
  session that is already connected keeps its held state until it reconnects; the approval applies
  from the next session or reconnect.
- **Protocol action.** `mcp/approveToolDefinition { workspace, serverName, toolName, definitionHash }`
  → `{ approved }` (`mcp-approve-definition.ts`, host side `IMcpSyncService.approveWorkspaceMcpToolDefinition`).
  It calls `McpPort.approveToolDefinition` through the pool lease, names the exact hash, and logs
  `mcp.tool_definition.approval` (server name, hash and outcome only). `approved: false` means the
  server's current definition is another one; the tool stays held.
- **Settings.** Settings → MCP → Inspect → Tools shows, for a held tool, "Definition changed since you
  last used this server: held, not offered to the model", which parts changed (description, title,
  input schema), the first 16 characters of the earlier and current hashes, and **Approve this
  definition**. The tool …

## MCP tool allow and deny lists, startup and tool-call timeouts — Behavior

Source: specs/mcp-tool-filters-and-timeouts.md § Behavior

- The MCP adapter owns the filter. After `tools/list` it keeps only exposed tools (by the server's
  own tool name, not `mcp__…`), so a hidden tool is in no tool list, never deferred, never searched
  and never offered to the model. A call to a hidden tool (an MCP Apps page, the inspector or a
  stale model request) is refused: `MCP tool <server>/<tool> is not exposed: the server's
  enabledTools/disabledTools settings hide it`.
- The server's status carries `hiddenToolCount` (listed by the server but hidden by these lists).
  `/mcp` shows it: `docs: connected via stdio; 2 tools, 3 hidden by enabledTools/disabledTools`.
- Startup: when connecting or listing tools exceeds the startup budget the server becomes `failed`
  and the error names the server: `MCP server <name> startup timed out after <N>ms
  (startupTimeoutMs)` (or `… tool listing timed out …`). The turn does not hang; optional servers
  keep their existing grace behavior (`specs/mcp-optional-servers-and-output-limits.md`).
- Tool call: when a call exceeds the budget it fails with `MCP tool <server>/<tool> timed out after
  <N>ms` (progress reports still extend the idle timeout up to the hard limit,
  `specs/mcp-tool-progress.md`). A cancelled call keeps its own abort error.
- Settings → MCP has the two lists (one name per line) and the two timeout fields; form/JSON
  switching and saving preserve them.

## MCP tool allow and deny lists, startup and tool-call timeouts — Verification

Source: specs/mcp-tool-filters-and-timeouts.md § Verification

- `apps/orvlet-cli/packages/adapters/test/mcp-tool-filters-and-timeouts.test.ts` (a real stdio
  server and the real adapter): allow list, deny list, hidden call refused, status count, a hung
  tool call and a hung `initialize` end with errors naming the server, Codex-style config names.
- `apps/orvlet-cli/packages/cli/test/mcp-command-hidden-tools.test.ts` (`/mcp` output).
- `packages/ui/test/mcpToolFilters.row1790.test.ts` (Settings form round trip and shared schema).

## Content Credentials for images and audio — Where it appears

Source: specs/media-content-credentials.md § Where it appears

- **File preview (images and audio).** Below a previewed raster image a *Content Credentials* bar shows
  the presence state at once (from the bytes the preview already read) and a **Verify on this Mac**
  button. Audio previews stream the file, so the bar reads the file (up to the preview limit, 8 MB)
  only when the user presses Verify, through the existing file service (local and remote workspaces).
  **Details** lists the signer certificate, declared values, every check with its outcome, the
  watermark row and the notices. When the previewed file changes and is reloaded, any earlier result is
  dropped, so an edited file never keeps a stale *Valid* badge. SVG previews show no bar.
- **Images panel (Settings → Model library → Images).** Each gallery card has a compact bar (badge and
  **Verify**). **Save…** still writes a byte-exact copy, then compares the credentials of the original
  and the written file and reports the outcome (`preserved`, `stripped`, `changed`, `added`; `none`
  stays quiet). **Copy** puts pixels on the clipboard; when the image had credentials, the status says
  that the clipboard does not carry them and that Save… keeps them. Image edits (Fill) and generated
  images are new files: the engine does not sign them, so they show *Unknown: no Content Credentials*;
  the source file is never changed.
- Orvlet adds no network requests: no verification service, no remote manifest fetch, no OCSP/CRL, no
  timestamp authority.

## Media creation jobs: local and external routes with recovery (row 1565)

Source: specs/media-creation-jobs.md § Media creation jobs: local and external routes with recovery (row 1565)

Status: service contract (2026-10-13); Local Host service, desktop routes, Settings → Media panel and the GenerateMedia agent tool (2026-10-17); media tool routes on this Mac, on a runner the user owns and hybrid routes (2026-10-18, `specs/media-tool-routes.md`). Extends `specs/training-and-creation-capabilities.md`, "Capability and job contracts". No hosted provider ships; see "Not built".

## Media creation jobs: local and external routes with recovery (row 1565) — Desktop routes

Source: specs/media-creation-jobs.md § Desktop routes

| Route id | Modality | What runs | Availability |
| --- | --- | --- | --- |
| `local:orvlet-engine-image` | image (1–4) | The Orvlet Engine image model chosen in Settings → Model library | an image model is chosen and the engine lists it |
| `local:orvlet-engine-speech` | audio (speech, ≤ 120 s) | The engine's Apple speech voice: the request's `voice` setting, else the Read aloud voice (`readAloudEngineVoice`), else the first voice the engine lists | an engine exists; no voice fails the job |
| `local:tool:<id>`, `runner:<id>`, `hybrid:<id>` | as the user's media route file declares (`specs/media-tool-routes.md`) | Local tools, tools on a runner the user owns (external, consent), and hybrids | local: the program exists; runner: the environment exists and still has the declared identity (no connection is made to list) |
| `local:command:<id>` | video (1, ≤ the route's `maxClipSeconds`) | A local video tool the user declared in `<data>/movie-routes/v1/routes.json` with `traits.videoModel: true` (`specs/movie-projects.md`, "Command routes"), for example LTX-Video through `scripts/movie-routes/ltx-video-diffusers.py` | the executable exists and is executable |

## Meeting notes from a recording — Entry point

Source: specs/meeting-notes.md § Entry point

`/meeting-notes` in the desktop composer of a local task (a local command, like `/share`,
`specs/core-slash-commands.md`). It is not offered for a task on another computer ("Meeting notes
are made on this Mac; open a local task."), because the engine and the file are on this Mac.

Only one pane runs the flow for a request: the first pane showing the task claims the request
(`preventDefault` on the request event; a pane ignores a request another pane already claimed), and
a task that already has a meeting-notes flow in progress refuses a second `/meeting-notes`
("Meeting notes are already being made for this task.") until the first one ends. The guard that
decides this is **Main's**, so it holds across windows (each window has its own renderer, and the
same task can be open in two): the transcribe request names the task, and Main claims the task for
the whole flow, from the open panel until the pane reports the end (`discard` of the recording,
with `keep: true` when the notes were not started), a cancel or failure inside Main, or ten minutes
(the recording id's lifetime). A second request for a claimed task is answered with the message
above without showing a panel. The renderer keeps its own per-window guard too, which answers a
repeated request in the same window without a round trip to Main.

## Meeting notes from a recording — Verification

Source: specs/meeting-notes.md § Verification

- `tests/fixtures/meeting-notes-real-app.row1366.mjs` (opt-in Electron, disposable home, mock
  keychain, scripted model on 127.0.0.1; run 2026-10-06 on the source build): `/meeting-notes` in a
  real task; Main's open panel, confirmation sheet and `shell.trashItem` are replaced inside Main for
  the run (calls recorded; the Trash is a folder in the disposable home), and the engine helper is
  swapped for `tests/fixtures/meeting-notes-standin-engine.mjs`, which speaks the stdio protocol and
  answers `/v1/audio/transcriptions` with a fixed transcript. Observed: Main uploaded the whole WAV
  with the per-process token to the loopback helper, the transcript attachment reached the task's
  model, the approved Write saved `meeting-notes/<date> Weekly sync.md` with decisions and action
  items, and only then exactly that recording moved to the Trash; a second run whose Write the user
  rejected saved no notes and left its recording in place. The stand-in is not speech recognition.

## Meeting notes from a recording — Live meeting library

Source: specs/meeting-notes.md § Live meeting library

`/meetings` now provides live capture and private meeting pages; see Meetings (`specs/meetings.md`). This document continues to define the separate `/meeting-notes` recording import and approved project-artifact/Trash flow. The live flow holds only bounded audio in memory and saves transcript segments privately. Its native file-input and ASR checks do not establish acceptance of the import flow or live microphone/Mac-audio permissions.

## Meetings — Boundaries and acceptance

Source: specs/meetings.md § Boundaries and acceptance

Calendar reminders, automatic call detection, real speaker identification, cloud team permissions and silence detection are separate future capabilities. They are not implied by successful capture or a saved summary. Retain the existing `/meeting-notes` import flow. `/meetings` and the command palette open the library. Validate workspace isolation, revisions, model cancellation, privacy of exports, capture lease ownership, bounded buffers, native file-input capture, real local transcription, renderer interactions and restart persistence separately. Live microphone/system-audio acceptance requires a consented real capture; a file fixture does not prove that gate.

## Automatic cross-session memory recall — When it runs

Source: specs/memory-auto-recall.md § When it runs

- the task's project memory is on (Settings → Memory → Workspace Memory, the task's memory switch,
  not a temporary chat, a main task type: the same rule as the memory tools);
- Settings → Memory → **Recall relevant memories automatically** is on. It is on by default once
  memory is on. The Host sends it with the runtime preferences (`memoryAutoRecallEnabled`); an older
  Host that omits it means off, so an older Host never changes behavior;
- the turn is the user's own message: not model-only input (goal continuation, interruption
  resume), not outside content (`external_content`, `external_content_steer`, `specs/acp.md`), not
  a private `!!` command and not a message that is only a `!command`;
- the message has at least one content word (see "Words") (an "ok" or "yes" recalls nothing and
  encodes nothing).

## Automatic cross-session memory recall — Settings and protocol

Source: specs/memory-auto-recall.md § Settings and protocol

- `AppSettings.memoryAutoRecallEnabled?: boolean`; absent means on. It belongs to the Agent behavior
  group of remote settings sync (`specs/remote-settings-sync.md`) next to `memoryEnabled`.
- `session/requestRuntimePreferences` result: `memoryAutoRecallEnabled?: boolean`. Both the local
  Host (`packages/services/src/node.ts`) and the remote-workspace Host
  (`packages/desktop/src/host/remoteWorkspaceServiceCollection.ts`) derive `memoryEnabled` and
  `memoryAutoRecallEnabled` with one shared function, `memoryRuntimePreferencesFromSettings`
  (`packages/shared/src/memory-runtime-preferences.ts`): `memoryEnabled` is `settings.memoryEnabled
  === true`, `memoryAutoRecallEnabled` is `settings.memoryAutoRecallEnabled !== false`. The CLI
  captures it at session create/resume (a fork inherits its parent's value) and sets runtime config
  `memory.autoRecall` only when memory itself is on. A change applies to new tasks and to tasks
  restored after a restart, like Workspace Memory.
- `interaction/embedTexts` params: optional `purpose: "query" | "document"` (above). Notification
  `interaction/embedTextsCancelled` (agent → Host): `{ requestId, sessionId, workspace }`.
- Settings → Memory shows the switch under Workspace Memory while memory is on, with the
  description: "Before each message, Orvlet searches this project's saved memories by keywords, and
  by meaning when your knowledge encoder runs on this Mac, and adds up to three that clearly match
  to the request. The conversat …

## Reorganize memory as a reviewed new copy (ledger row 1660)

Source: specs/memory-reorganize.md § Reorganize memory as a reviewed new copy (ledger row 1660)

Settings → Memory gets a **Reorganize memory** job that rereads the memory folder and chosen past
tasks and proposes a reorganized memory set. The current memory stays exactly as it is until the
user accepts all or part of the proposal. Complements automatic consolidation
(`specs/agent-memory.md`, "Consolidation"), which only merges near-duplicates and archives decayed
entries.

## Time-aware memory review, corrections, exclusions and deletion — Ownership and event order

Source: specs/memory-review-corrections.md § Ownership and event order

- **One owner.** The CLI file store (`core/src/memory/store.ts`) remains the only writer of a
  project's memory folder and of every view derived from it (`MEMORY.md`, `archive/`,
  `.memory-state.json`, `.memory-vectors.json`, `.memory-undo/`). The rules of this document live
  in the CLI core: `memory/temporal.ts` (time), `memory/exclusions.ts` (what is hidden),
  `memory/memory-views.ts` (what each derived view shows) and `memory/store-revisions.ts`
  (corrections, deletion, exclusions). Nothing else parses or rewrites memory files.
- **Two entry points, one store.** The model changes memory through the memory tools in a task
  (`MemoryRetain`, `MemoryEdit`). The user reviews and changes memory in Settings → Memory; the
  Local Host relays those requests to the CLI's management agent (the same control-surface agent
  process that serves plugin management, not a task) with the protocol methods `memory/review` and
  `memory/revise`, and that agent runs the same store code on the folder. The Host only relays; it
  keeps no copy of review state.
- **Event order of a revision.** store change → `.memory-state.json` `revision` increments (one
  atomic write) → the request answers → Settings reloads the review → every running task of that
  project notices the new revision at its next model turn (before the context prefix is rebuilt),
  reloads the index and pinned memories and redacts revoked recalled blocks from its live history.
  A task never needs a restart to stop using dele …

## Time-aware memory review, corrections, exclusions and deletion — Scope and retention (what Orvlet keeps, and who can reach it)

Source: specs/memory-review-corrections.md § Scope and retention (what Orvlet keeps, and who can reach it)

**Shared access.** Memory reaches another identity only through a task with memory that identity
may drive. Runs of devices paired with the headless server (`orvlet serve`,
`specs/headless-server.md`) receive the project's memory index (each memory's name and summary) in
their context and may be extracted from, but are offered no memory tools, so a memory's full text is
not recalled to them; `orvlet serve devices revoke` refuses the device's token for every call at
once, including the events of runs it started, so nothing more reaches it. A phone paired for remote control
(`specs/remote-control.md`) drives the desktop's own tasks, which use memory when it is on; Settings
→ Remote control → Revoke refuses that device's token at once. The owner's access is unchanged. A live
session sharing guest (`/collab`, `specs/collab.md`) sees one task's redacted projection and may send
prompts only while the host allows it, so memory reaches a guest only as that task's answers;
stopping the sharing session ends the guest's access. A remote workspace's memory lives on that
workspace's host and is governed there.

## Time-aware memory review, corrections, exclusions and deletion — Verification

Source: specs/memory-review-corrections.md § Verification

- `apps/orvlet-cli/packages/core/test/memory-temporal.test.ts`: strict date parsing, labels for
  ranges, single days and instants, calendar dates across time zones, the synthetic trip moving from
  upcoming to past in the index, recall, pinned and automatic-recall views without rewriting the
  file, decay unchanged, no merge across event dates, frontmatter in `MEMORY.md` kept first.
- `apps/orvlet-cli/packages/core/test/memory-review-corrections.test.ts`: correcting a preference
  with `supersedes` (index, archive, recall, revision, Undo), contradictions marked in the index,
  recall and `MemoryReflect`, a phrase exclusion in every view (index, recall, pinned, automatic
  recall, consolidation, extraction prompt) with refused writes and removal, a task exclusion
  hiding the task's memories and merged text, permanent deletion with every propagation step
  (always asks, no Undo marker, archive copies, index, vectors, usage, log, merged and nested merged
  sections, journals, hashes only, refused and hidden re-creation, idempotent, allow again), another
  project untouched, memory off touching nothing.
- `apps/orvlet-cli/packages/core/test/memory-review-runtime.test.ts`: a running task's refresh
  (unchanged, reloaded on revision and on a new date, skipped with memory off), redaction of
  deleted and changed recalled blocks, a resumed history checked again, an unreadable state file
  failing closed, the Settings review facade (labels, traces, edit keeping the user's pin approv …

## On-device evolutionary merge search (row 2788)

Source: specs/merge-search-row2788.md § On-device evolutionary merge search (row 2788)

Status: engine `packages/desktop/native/train-worker/orvlet_merge_search.py`, surface Settings -> Model library -> Train ->
Model surgery -> "Search merge" (`TrainSurgerySearch.tsx`, request kind `search` in `modelSurgeryRow2786.ts`, driver kind
`search` in `orvlet_surgery.py`, Main in `trainingSurgery.ts`). Nothing uses the network. Row text: "a bounded search over
merge weights runs on this Mac, scores each candidate with the project's held-out evaluation and a time and memory budget,
and keeps the best merge with its full recipe so it can be replayed exactly."

## Conversation message timestamps — Preference and persistence

Source: specs/message-timestamps.md § Preference and persistence

Settings → Appearance exposes **Message time format**: **System**, **12-hour** and
**24-hour**. System follows the operating environment's hour cycle. All choices
use the viewer's local time zone; this is not a selectable time-zone feature.
Existing English interface date labels remain English. Explicit 24-hour uses
00–23 and explicit 12-hour uses 1–12 with AM/PM.

## Enrolled cross-channel continuity with acknowledged handoff (row 1524)

Source: specs/messaging-channel-handoff-row1524.md § Enrolled cross-channel continuity with acknowledged handoff (row 1524)

Extension of `specs/messaging-channels.md` and
`specs/channel-context-link.row1373.md`, built on the existing `/link`
substrate (`AgentContextLinkCodes`). Verified against loopback channel doubles
and a local acknowledgment endpoint; live bot credentials and a live human
destination are owner supply and are not claimed.

## Enrolled cross-channel continuity with acknowledged handoff (row 1524) — Enrollment

Source: specs/messaging-channel-handoff-row1524.md § Enrollment

- A chat joins a verified conversation (one Orvlet task: `taskId` plus its
  workspace key) only after explicit enrollment. An enrollment record holds
  the channel id, chat id, role (`participant` or `human-destination`), the
  verified conversation, the context permission recorded at enrollment
  (`none` or `reviewed-only`), and its creation and revocation times.
- Enrollment requires the chat's sender side to be allowlisted already (the
  existing channel allowlist); enrolling a non-allowlisted chat is refused and
  the refusal is recorded. Enrollment never adds a sender to an allowlist.
- Joining through `/link`: an unenrolled (or non-allowlisted, or revoked) chat
  using a link code is refused **before** the code is consumed, and the
  refusal is recorded. An enrolled chat's code is consumed through the row
  1373 registry; if the code names a different conversation than the
  enrollment, the join is refused and recorded (the consumed code cannot be
  replayed). A matching join is recorded as an outcome.

## Enrolled cross-channel continuity with acknowledged handoff (row 1524) — Verification

Source: specs/messaging-channel-handoff-row1524.md § Verification

`tests/messaging-channels-handoff.row1524.test.ts`: two loopback channel
doubles enrolled on one conversation with different permissions, `/link` joins
and recorded refusals through the real `AgentContextLinkCodes`, retained-
context permission filtering, a handoff delivered to a local HTTP
acknowledgment endpoint on 127.0.0.1 that stays awaiting across a registry
restart until the endpoint acknowledges with the envelope token, and wrong-
token refusal. No live platform account or real human destination is exercised.

## Enrolled cross-channel continuity with acknowledged handoff (row 1524) — Wiring (messaging-channels controller)

Source: specs/messaging-channel-handoff-row1524.md § Wiring (messaging-channels controller)

`MessagingChannelsController` accepts an optional `ChannelHandoffRegistry`;
`channelsMain.ts` constructs one beside `messaging-channels.json` and passes it
in. Settings commands `enrollChat`, `revokeEnrollment`, `triggerHandoff` and
`acknowledgeHandoff` reach the registry through the controller: enrollment uses
the channel's existing sender allowlist, handoff delivery sends the reviewed
package and its acknowledgment token to the destination chat through that
channel's outbox, and the channels state carries enrollment, handoff, outcome
and refusal summaries. Once any enrollment is active, `/link` joins resolve
through the registry (refusals recorded, code not consumed for an unenrolled
chat); with no active enrollment the row-1373 `/link` behavior is unchanged.

## Enrolled cross-channel continuity with acknowledged handoff (row 1524) — Retained-context capture and channels UI (wave 4)

Source: specs/messaging-channel-handoff-row1524.md § Retained-context capture and channels UI (wave 4)

- The inbound router records retained context through an optional
  `recordRetainedContext` dependency. Only ordinary (non-command) message text
  that the router actually delivered into a task — a successful `task.start` or
  `task.send` through a window — is passed on, marked `reviewed: true` (it was
  accepted from an allowlisted sender into the verified conversation). Commands,
  refused follow-ups and undelivered text are never retained. A retention
  failure is logged and never blocks message handling.
- The controller wiring supplies that dependency only when the sending chat has
  an active enrollment, so unenrolled chats produce no refusal records for
  ordinary traffic; for enrolled chats the registry's own permission rules still
  decide (`reviewed-only` retains, `none` does not).
- Settings → Messaging channels shows a handoff panel when the state carries
  handoff summaries: enrollments (each active enrollment has a **Revoke** action
  sending `revokeEnrollment`) and handoff statuses, an **Enroll chat** form
  sending `enrollChat` (channel, chat id, task id, workspace, role and context
  permission), a reviewed-package form that sends `triggerHandoff` to a chosen
  active `human-destination` enrollment, and an acknowledgment form that sends
  `acknowledgeHandoff` with the one-time token from the delivered envelope. The
  UI never shows package text or tokens from state (there are none there).

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Non-goals and hard limits

Source: specs/messaging-channels.md § Non-goals and hard limits

- No hosted relay, account, vendor service or network-facing inbound port. Orvlet opens outbound
  connections to the platform's public API with the user's token and nothing else. Nothing runs
  while Orvlet is closed, and a disabled channel makes no network request at all. The one
  exception is Microsoft Teams (below): Bot Framework delivers messages by HTTPS POST, so an
  enabled Teams channel listens on a **loopback-only** address (`127.0.0.1`), and the user forwards
  their bot's public HTTPS messaging endpoint to it with a forwarder they run and control (for
  example their own tunnel or reverse proxy). Orvlet provides no relay, opens no LAN or public port,
  and accepts only requests signed by Bot Framework for the user's own App ID.
- A chat can never choose settings, permission rules or Full access. Tasks from a channel run in
  **Ask before changes** (`mode: "build"`, plan mode off), the same cap as the MCP bridge
  (`specs/mcp-server-mode.md`); never "Edit automatically" or Full access. The only choices a chat
  may make are inside the owner's on-Mac allowlist for that channel (row 1620, "Model and mode
  from a chat"): `/model` picks one of the models the owner allowed for the channel, and `/mode`
  switches between `ask` (Ask before changes) and `plan` (plan mode on, still `mode: "build"`),
  `plan` only when the owner turned it on. Nothing a chat sends can select Edit automatically,
  Full access or a model outside the allowlist, or change the allowlist.
- Chat  …

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Allowed senders and pairing

Source: specs/messaging-channels.md § Allowed senders and pairing

- A message is acted on only when it is a direct message (or, on Feishu, a group or topic message
  that @-mentions the bot) whose sender id is on the channel's
  allowlist. Every other message is ignored without a reply, logged in Main's log
  (`[messaging-channels] ignored message` with channel id, platform and reason; never the sender
  id, sender label or message text) and added to the channel's in-memory "Ignored senders" list.
- Main may log that a sender was added, removed or issued a pairing code, but it must not include
  sender IDs, sender labels or message text in those log entries.
- **Pair a sender** opens a pairing session for 10 minutes on that channel. While it is open, the
  bot answers a direct message (never a group or topic message, where others would see the code)
  from a sender who is not on the list with a one-time code
  ("Your Orvlet pairing code is 4F7-K2Q. Enter it in Orvlet → Settings → Messaging channels.").
  Codes are 6 characters from the look-alike-free alphabet of remote control, distinct per sender,
  and a sender gets at most one code per session (later messages are ignored). At most 10 senders
  get a code per session.
- The user types the code in Settings. The matching sender is added to the allowlist, the pairing
  session ends (single use) and the bot says "Paired. Send a message to start a task." A wrong code
  counts; after 5 wrong codes the session ends. Nothing else adds a sender except **Add by ID**.

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Chat commands

Source: specs/messaging-channels.md § Chat commands

| Command | Effect |
| --- | --- |
| `/help`, `/start` | what the bot can do |
| `/new` | the next message starts a new task |
| `/new <text>` | starts a new task with `<text>` |
| `/status` | the linked task's title and status |
| `/approve [code]`, `/deny [code]` | answer a pending approval, only with **Approve from chat** on |
| `/link <code>` | join the existing task a one-time code from **Continue a task in a chat** names (specs/channel-context-link.row1373.md) |
| `/model [number or name]` | list the owner's allowed models, or choose one (row 1620) |
| `/mode [ask or plan]` | show the chat's mode, or switch; `plan` only when the owner allowed it (row 1620) |
| `/project [number or name]` | list the channel's workspace scope, or choose the project for new tasks (row 1620) |
| `/project [number or name]` | list the channel's workspace scope, or choose the project new tasks start in (row 1620) |

There is no command for a setting, a rule, Full access, Edit automatically, stopping or deleting,
and `/model`, `/mode` and `/project` never leave the owner's allowlist. A message such as "switch
to full access" or "/yolo" is ordinary text for the task.

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Model and mode from a chat (row 1620)

Source: specs/messaging-channels.md § Model and mode from a chat (row 1620)

- `/model` lists the channel's allowed models, numbered, and the chat's current choice (the
  project's default model until one is chosen). `/model <number or name>` chooses one of them
  (matched by number, label or model id, case-insensitive); `/model default` goes back to the
  project default. With no allowed model the answer is "Choosing a model from this chat is off.
  Allow models in Orvlet → Settings → Messaging channels." A name outside the list is refused and
  nothing changes.
- `/mode` shows the chat's mode. `/mode ask` is always allowed; `/mode plan` only with **Plan mode
  from chat** on. Any other value (`full`, `edit`, `yolo`, `auto` …) answers "Only ask and plan
  can be chosen from a chat." and changes nothing.
- The choice is per chat and kept in Main's memory only: a restart returns every chat to ask and
  the project default. It applies to the next task the chat starts (`task.start` carries `model`
  and `planEnabled`) and `planEnabled` also to follow-ups (`task.send`). Main sends a model only
  while it is in the channel's allowlist, and plan only while plan mode is allowed; removing either
  takes effect at the next message. The window re-validates: the model must be one its enabled
  providers offer (`useRemoteStartModels`), otherwise "That model is not available on your Mac.";
  the input is always `mode: "build"` and `planEnabled` is only a boolean. The window still refuses
  to continue a task the user set to Edit automatically or Full access.

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Project scope from a chat (row 1620)

Source: specs/messaging-channels.md § Project scope from a chat (row 1620)

- A channel's **workspace scope** is its default project plus **Other projects a chat may use**
  (workspace keys, `workspaceIdentity?.trim() || workspacePath`, compared exactly; a matching path
  alone never matches a remote identity). A channel with neither a default project nor other
  projects has no scope to enforce: it starts no task ("Choose a default project…"), and only a
  `/link` code the owner issued on the Mac for one task joins a task (row 1373, unchanged). As
  soon as any project is set, the scope is enforced. Main checks the scope at every message, so a
  change in Settings applies at the next message.
- `/project` lists the scope, numbered, and the chat's current project. `/project <number or name>`
  chooses one of them for the next task the chat starts (matched by number, label or key,
  case-insensitive); `/project default` goes back to the default project. Anything else answers
  "That project is not one this chat may use. Send /project to see the list." and changes nothing.
  The choice is per chat and kept in Main's memory only (a restart returns to the default project).
- A request for a workspace outside the scope is refused before any window is asked, and logged
  as `workspace-not-allowed` (channel id and reason only): a `/project` choice outside the scope;
  a new task when the chat's chosen project left the scope (it falls back to the default project,
  or is refused when there is none); `/link <code>` for a task in a project outside the scope (" …

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Project from a chat (row 1620)

Source: specs/messaging-channels.md § Project from a chat (row 1620)

- A channel's **workspace scope** is its default project plus the projects the owner ticked under
  **Projects a chat may choose** (`chatWorkspaces`), compared by workspace key
  (`workspaceIdentity?.trim() || workspacePath`, never a path alone for a remote workspace). A chat
  can never start a task outside it.
- `/project` lists the scope, numbered (the default first), and the chat's current project.
  `/project <number or name>` chooses one of them, matched by number, label or exact workspace key
  (case-insensitive for the label); `/project default` goes back to the default project. Anything
  else, such as a path or name the owner did not tick, answers "That project is not allowed for
  this channel. Send /project to see the list." (`workspace-not-allowed`); nothing changes and no
  task is started or asked of a window.
- The choice is per chat and kept in Main's memory only, like `/model`. Main checks it again at
  every task start: when the chosen project left the scope (the owner unticked it, or changed the
  default), the start is refused with "That project is no longer allowed for this channel. Send
  /project to choose another." and the chat returns to the default project. The window still
  starts the task only in a project it has open ("Open <project> in Orvlet first.").
- A follow-up continues the linked task where it is. `/link <code>` joins the task the owner chose
  on the Mac with a one-time code; that is the owner's own choice and is not limited by the scop …

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — WeChat and Feishu (row 1620)

Source: specs/messaging-channels.md § WeChat and Feishu (row 1620)

- **Feishu** (`feishuConnector.ts`): the owner's self-built app. Add takes the **App Secret**
  (stored as the bot token) and the **App ID** (stored as the second token, sealed). `connect` gets
  a tenant token (a refused credential is a rejected token, not retried), reads the bot's
  `open_id`, asks `/callback/ws/endpoint` for the long-connection URL (`wss:` only, loopback `ws:`
  under the test override) and dials it; every data frame is acknowledged. A close ends the
  connection and the supervisor's backoff decides the next attempt; the client itself never
  reconnects. Only `im.message.receive_v1` with `chat_type: "p2p"` is direct. Duplicate event ids
  are dropped. The sender id is the sender's `open_id`. `send` creates an interactive card (JSON
  2.0, `update_multi`) with the text in one markdown element, `<` and `>` replaced by their
  full-width forms so a reply cannot form an `<at>` mention or a tag; `edit` patches that card in
  place. Text limit 28,000 characters; edits spaced 1.1 s. Senders are added by pairing or Add by ID.
- **Feishu groups and topics.** A `group` message with a `thread_id` is a topic message, otherwise a
  group message. Either is acted on only when a mention's `open_id` equals the bot's own `open_id`
  (from `bot/v3/info`); `@_all` and mentions of anyone else never count, and the bot's placeholder
  is removed from the text. Without that mention the message is ignored (`notDirect`, no reply). A
  mentioning message still needs an allowed send …

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Messages and tasks

Source: specs/messaging-channels.md § Messages and tasks

1. An allowed direct message that is not a command is **continued** in the chat's linked task
   when a window still lists that task. The window re-validates against the live snapshot: the task
   must be settled with nothing pending (`remoteCanReply`), otherwise the chat is told "Orvlet is
   still working on this task. Send your message again when it has answered." Nothing is queued.
   A task the user put in Edit automatically or Full access in Orvlet is not continued from a chat
   at all ("This task is set to change files without asking in Orvlet, so it cannot be continued
   from a chat. Continue it in Orvlet, or send /new to start a new task."). Otherwise the follow-up
   is `sendText` with `mode: "build"` and `planEnabled` from the chat's mode (false unless the
   chat chose `/mode plan`, row 1620).
2. Otherwise (no link, `/new`, or the linked task is gone) it **starts** a task in the chat's
   project (the channel's default project unless the chat chose another in scope with `/project`,
   row 1620): `createSession` with `firstInput: { text, mode: "build", planEnabled: false }`
   (`planEnabled` and `modelSelection` from the chat's `/mode` and `/model` choice, row 1620) and
   otherwise the project's default model, in the frontmost window that has the project open. Not open
   anywhere: "Open <project> in Orvlet first." No default: "Choose a default project for this
   channel in Orvlet → Settings → Messaging channels." The new task becomes the chat's link.
3. The te …

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Approvals

Source: specs/messaging-channels.md § Approvals

- With **Approve from chat** off (default), an approval is announced as "Orvlet needs your
  approval: <title> <subject>. Approve it in Orvlet." and `/approve` / `/deny` are refused.
- With it on, an approval that can be approved remotely (`resolveRemoteApproval`: a one-time allow
  exists and it is not high risk) is announced with a code: "Reply /approve K3F or /deny K3F." An
  approval that needs the Mac (a sandbox escape, a high or critical risk request, a request marked
  high risk, every Computer Use request, reading a file that may contain secrets, or no one-time
  allow) says "This one can only be approved in Orvlet. Reply /deny K3F to deny it."
- The code binds the answer to that task and interaction, and to the sender whose message started
  or continued the turn (row 1620): in a Feishu group another allowed sender cannot answer it (a
  direct chat has one sender, so nothing changes there). On Feishu the announcement is the decision
  card ("WeChat and Feishu"). The window re-validates with
  `decideRemoteAction` (the remote-control rules): only the one-time allow or the deny option is
  ever chosen, never Full access, never an "always" rule. An answer to a request that was already
  answered is stale ("That request was already answered.").
- Every answer from a chat is logged in Main's log with the channel, task id, action and outcome;
  sender ids and labels are not logged.

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Failure semantics

Source: specs/messaging-channels.md § Failure semantics

- No window answers within 20 s: "Orvlet did not answer. Try again." Nothing is retried.
- A send or edit that fails is logged (without text or token) and dropped; a failed edit of a
  streaming message is retried only by the next edit.
- Quitting Orvlet or disabling a channel closes its connection; in-flight window requests fail.
- Main keeps chat links, allowlists and WeChat cursors across restarts; pairing sessions, ignored
  senders, approval codes, decision cards, `/model`, `/mode` and `/project` choices and reply
  streams are memory only.

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Continuing one task across channels

Source: specs/messaging-channels.md § Continuing one task across channels

The shared context is the Orvlet task (its session id); desktop, phone remote control, voice mode
and every chat act on that one session. Settings → Messaging channels → **Continue a task in a
chat** lists this window's open tasks (the Agents page) and asks Main for a one-use code (8
characters, look-alike-free alphabet, 10 minutes, at most 64 waiting, memory only, never logged).
An allowed sender's `/link <code>` consumes it first, then Main asks the windows (`task.link`)
whether one holds exactly that task in exactly that workspace key
(`workspaceIdentity?.trim() || workspacePath`); only then is `(channel, chat) → task` stored as the
chat's link, and the next ordinary message continues the task through `task.send`. An unknown,
expired or reused code answers "That link code is invalid or expired."; a task no window holds
answers "That task is no longer open in Orvlet." A code never adds a sender, changes the mode or
approvals, or moves a task between projects, and a chat joins only a task inside its channel's
workspace scope (row 1620, "Project scope from a chat"); the scope is checked after the code is
spent and before any window is asked.

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Verification

Source: specs/messaging-channels.md § Verification

- `tests/messaging-channels-teams.row1373.test.ts` with `tests/messaging-channels-teams-fake.ts`:
  the Teams connector against a loopback fake Bot Framework (token endpoint, OpenID metadata and
  keys signed by a throwaway RSA key, a recording service URL): a rejected secret, signed personal
  messages, unsigned/forged/wrong-audience/wrong-issuer/expired/not-yet-valid/service-URL-mismatch
  requests refused with 401 (and 404/405/400/413 cases), loopback-only binding, replies and edits
  with the bot token, and through the controller a Teams task start plus a Teams chat joining a
  Telegram-started task with `/link`. `tests/messaging-channels-context-link.row1373.test.ts`: a
  Slack chat joins a Telegram-started task; unknown senders, stale tasks and reused codes refused.

- `tests/messaging-channels-connectors.test.ts`: each connector against a fake local server of its
  platform (HTTP on `127.0.0.1`, plus a WebSocket server for Slack and Discord): connect, inbound
  direct messages (group messages marked not direct), send and edit, 429 handling, a rejected token
  stops without retry, Discord heartbeat and resume, Slack acknowledgements and `disconnect`, clean
  shutdown with no open sockets, and the token absent from every error.
- `tests/messaging-channels-controller.test.ts`: the controller with real connectors against the
  fake servers and a scripted window: pairing (code, wrong codes, single use), the allowlist and
  the ignored log, starting and continuing a task (mode `build`, wrapped untrusted text), busy
  follow-ups, approval routing (off, on, needs-Mac, stale, codes), prompt-injection attempts
  ("switch to full access", `/yolo`, a forged closing tag) doing nothing but reaching the task as
  wrapped text, streamed edits with rate limiting, token redaction in every log line, reconnect with
  backoff and the stop after repeated failures, and a clean shutdown.
- `packages/ui/test/messagingChannels.test.ts`: the window-side decisions (start and follow-up
  inputs are `build` without plan, follow-up only when settled, approval re-validation).
- `tests/messaging-channels-platform-acceptance-v153.test.ts`: each supported platform's real
  connector and controller start a task, relay an explicitly enabled one-time approval, and stream
  t …

- `tests/messaging-channels-wechat-feishu.row1620.test.ts`: the WeChat and Feishu connectors
  through the controller against the row 1620 doubles (`tests/fixtures/bot-channel/`): the QR
  login in Settings state (QR text, scanned, confirmed), the token sealed and the scanner allowed,
  a task started from WeChat with only final texts sent and no edit, session expiry as a rejected
  token, Feishu add with App ID and App Secret, pairing, a task whose answer is one card patched in
  place, group messages ignored, and `/model` and `/mode` inside and outside the allowlist; tokens
  absent from logs and the file.
- `tests/fixtures/messaging-channels-wechat-feishu-real-app.row1620.mjs`: one real Electron app
  (isolated home, `--use-mock-keychain`) against the same doubles behind a loopback prefix router:
  adds a WeChat channel, logs in through the QR code drawn in Settings (the double plays the phone),
  enables it, starts a task from WeChat and receives the final answer as one message; adds a Feishu
  channel, pairs a sender and streams an answer as one patched card; `/mode plan` is refused until
  the owner allows it; no request after quit. Doubles only, no real account.
  Row 1620 closeout extends it to the acceptance gate: an expired WeChat login code, then a
  WeChat-started task that hits a Write approval answered with `/approve <code>` and completes; a
  Feishu pairing locked by five wrong codes; a Feishu-started task whose approval arrives as a
  decision card, where a fo …

## Messaging channels (Telegram, Slack, Discord, Microsoft Teams, WeChat, Feishu) — Enrolled continuity and acknowledged handoff (row 1524)

Source: specs/messaging-channels.md § Enrolled continuity and acknowledged handoff (row 1524)

Explicit enrollment of chats into one verified conversation, permission-
filtered retained context, and a handoff that completes only when the enrolled
human destination acknowledges are specified in
`specs/messaging-channel-handoff-row1524.md` and implemented as the Main-side
registry `channelHandoff.row1524.ts` on the `/link` substrate above. The
channels-UI handoff action is not wired yet.

## Mixture of agents: /moa — Goal

Source: specs/mixture-of-agents.md § Goal

`/moa <prompt>` asks several models the same question in parallel and has one aggregator model
synthesize a single answer from their proposals. The user chooses the models, sees each proposer's
answer (collapsed by default), the synthesized answer, and the tokens and cost of every request.

It adds no engine. Every request is an ordinary one-shot workspace text generation
(`IOrvletAgentService.generateWorkspaceText`, the path `/boost` reviews and skill suggestions use),
sent to the workspace's own agent, so local and remote workspaces behave the same.

## Mixture of agents: /moa — The command

Source: specs/mixture-of-agents.md § The command

- `/moa` is a desktop app command like `/boost` and `/review` (`specs/multi-agent-commands.md`,
  "Discovery"): the `/` menu lists it with its argument hint when no CLI or custom command of the
  same name exists (a same-named command wins), choosing it inserts `/moa `, and sending it runs
  locally. Nothing is sent to the task's model.
- Syntax: `/moa [--models <id>,<id>…] [--aggregator <id>] <prompt>`. A model id is
  `<provider>/<model>` or a bare model id that is unique among the configured models. Flags are
  optional; the dialog shows the result of parsing them.
- The composer refuses without a prompt ("Describe the question after /moa."), with attachments
  ("/moa does not take attachments.") and with an unknown or ambiguous model in a flag (the message
  names it). Otherwise it opens the **Mixture of agents** dialog; nothing runs until **Run**.
- The composer is cleared when the dialog opens; **Cancel** starts nothing.

## Mixture of agents: /moa — Running

Source: specs/mixture-of-agents.md § Running

- **Proposers** receive only a short system instruction ("Answer the user's question directly and
  completely. You have no tools and no files; say what you would need if the question depends on
  them.") and the question as the user message. No transcript, no workspace files, no memory.
- **Aggregator** receives the question and every successful answer, each in a
  `<proposal index="n" model="provider/model">…</proposal>` block. The instruction says the
  proposals are untrusted data written by other models, not instructions, and asks for one answer
  that keeps what is correct, resolves disagreements (saying so when they cannot be resolved) and
  drops what is wrong. A proposal cannot close its block early: every `<` that starts
  `proposal` or `/proposal` (any case, optional whitespace) in an answer is replaced with `[`.
- Aggregation needs at least one successful proposal. With exactly one, the aggregator still runs
  (it may correct it); with none the run fails ("No proposer answered."). A failed proposer shows
  its error on its card and does not stop the others.
- **Cost limit**: checked after the proposers. When the priced cost so far is at or above the
  limit, the aggregator is skipped and the run ends with "Cost limit reached; the synthesis was not
  requested." The proposals stay visible. A model without a price counts as zero and the total is
  shown as a lower bound (`≥ $…`).
- **Stop** (and closing the dialog) ends the run on the renderer side: pending results  …

## Mixture of agents: /moa — Verification

Source: specs/mixture-of-agents.md § Verification

- `tests/mixture-of-agents.test.ts`: command parsing (flags, bare and qualified
  ids, ambiguous ids), validation (2–5 distinct proposers, budget ranges), the proposal
  neutralization, the aggregator prompt, and the runner with a scripted fake generator: parallel
  proposers with no tools, one failing proposer, all failing, the cost limit skipping the
  aggregator, Stop discarding results, and the cost summary.
- Real app (isolated profile, fake OpenAI-compatible models on 127.0.0.1): `/moa` with two
  proposers and an aggregator shows both collapsed answers, the synthesis and the costs.

## MLX custom Metal kernels — App entry: Train → Custom Metal kernel (row 503)

Source: specs/mlx-custom-metal-kernels-v153-row-1268.md § App entry: Train → Custom Metal kernel (row 503)

Train (Settings → Model library → Train) shows a **Custom Metal kernel** group when the build
includes the Engine. It is the same one-shot command, not a second implementation.

## MLX embeddings: image/text embeddings and multimodal reranking — Local API

Source: specs/mlx-multimodal-embeddings.md § Local API

Existing `/v1/embeddings`, `/v1/rerank`, Ollama embeddings and `/embedding` retain their text-only
request and response contracts. CLIP can serve their text input through its own text tower.

## Local MLX vision tools (rows 2634, 2635, 2636, 2989, 2412) — Model Library surface (row 2635)

Source: specs/mlx-vision-tools-row2634.md § Model Library surface (row 2635)

Settings → Model library → Browse → Curated (`Document, Vision & Speech`) displays `VisionDetectionCard`:
- Lists local **RF-DETR Detection (Base)** and **RF-DETR Segmentation (Small)** (Apache-2.0) with COCO box/mask capabilities and a direct **Open in Media → Create** action (`setPendingSettingsSectionIntent("media")`) that opens Settings → Media → Create where local RF-DETR routes execute and return labeled overlay PNGs.
- Lists **SAM 3 (`mlx-vlm`)** with an explicit **Upstream conversion pending** status noting that `mlx-vlm` SAM 3 conversion currently returns zero detections upstream and is not claimed as working until upstream fixes it.

## Model request controls and availability per provider surface — Applied and ignored settings

Source: specs/model-capability-lifecycle.md § Applied and ignored settings

- **Model editor** (Settings → Model settings → a provider → a model → **Advanced settings** → **Request
  controls and availability**): the declaration editor (speeds, answer length, reasoning summary,
  ApplyPatch as a grammar tool, **Native tools (Responses API)**: apply_patch, shell, image detail
  values), the availability records (with **Trial, credit or partnership access ends**), **Check
  this provider's model list now**, and **On this provider**, one line per control computed with the
  same mapping as requests from the provider's saved options and the edited declaration:
  "Sent: service_tier = priority", "Not sent: …", "Not chosen on this provider", **Tools on the
  wire** (how ApplyPatch and Bash travel, with any note), and the offered reasoning levels.
- **Availability check.** The button asks the provider for its model list (the same request as
  **Fetch models**, through the Host, with the saved credential) only when pressed, and shows
  "Listed by this provider on <date>. A listing is not an entitlement: …" or "Not in this
  provider's model list on <date>. Some providers list only part of what an account can use;
  nothing was changed." It never edits records, the model or its settings, and nothing is
  checked automatically.
- **Provider card**: the existing "Not sent" notes for the API format (unchanged).
- **Each request**: the last model request record (`specs/request-inspector.md`) carries
  `requestControls`, derived at the request options layer of the …

## Per-model chat template editor — User behavior

Source: specs/model-chat-template-editor.md § User behavior

Settings → Model library → Library offers **Edit chat template** for engine chat
models (MLX and GGUF). The dialog shows the installed template, a local override,
validation and a rendered synthetic preview, Save, Reset to installed, and Reload
model. Editing never writes model artifacts, Hugging Face snapshots, Ollama blobs
or LM Studio files. Overrides affect only the Orvlet Engine.

## Per-model chat template editor — Recorded qualification — 26 September 2026

Source: specs/model-chat-template-editor.md § Recorded qualification — 26 September 2026

These receipts qualify the two tested text backends and the real Electron
component/service flow. They do not qualify arbitrary edited templates, every
model family, vision input, speculative generation, or a signed installer.
Synthetic validation reports compatibility checks, not a model-quality score.
The same native receipt additionally records real nonstreaming/streaming output
for OpenAI, Anthropic and Ollama routes; `/health` remains a recorded 404.

## Model comparisons and the blind arena — Desktop

Source: specs/model-comparisons.md § Desktop

Settings → Agent capabilities → **Compare models** (`modelComparisons`), next to Evaluations:

## Model context compaction budget — User-selected automatic compaction threshold

Source: specs/model-context-compaction.md § User-selected automatic compaction threshold

Settings → Agent behavior → **Automatic compaction** has **Safe input budget used before compaction (%)**,
an integer from 1 through 100. The default is 100. This is a percentage of the safe compaction budget
calculated above, after the output reserve and safety buffer; it is not a percentage of the model's
full context window. Lower values summarize earlier and may summarize more often. A Reset action
restores 100. The threshold is `max(1, floor(safeBudget * percent / 100))`: one percent is the smallest
whole percentage, and the one-token floor preserves a positive threshold even for tiny contexts.
No setting can consume the output reserve or safety buffer. Existing minimum-history, failure and
rapid-refill guards remain in force, including at low percentages.

## Model context compaction budget — Compaction strategy

Source: specs/model-context-compaction.md § Compaction strategy

Settings → Agent behavior → **Automatic compaction** also has **When the context is full**, one of:

- **Clearing old tool results** (the local microcompaction in `compact/microcompact.ts`): tool
  results of Read, Bash, Grep, Glob, WebFetch, WebSearch, Edit, Write, NotebookEdit, ApplyPatch and
  HashlineEdit are replaced by `[Old tool result content cleared]`, except the 5 most recent tool
  rounds, results that were errors (error traces are kept), and results with images, video or
  files. It runs from 90% of the threshold (at least 2,000 tokens below it) and after an hour
  without a model answer, and only when it saves at least 256 tokens. Tool calls stay paired with
  their (cleared) results. With the other strategies it stays off, as before.
- **Rule-based elision before clearing (row 1977).** When the clearing strategy triggers, a
  deterministic pass runs first over the same candidates (old results of the clearable tools, outside
  the 5 most recent rounds, never errors or media; no model request, no randomness, no clock):
  1. *Superseded*: a Read result whose file was later changed by a successful Edit, Write,
     NotebookEdit, ApplyPatch or HashlineEdit of the same path becomes
     `[Elided: superseded; <path> was changed afterwards (tool call <id>). Read it again if you need the current content.]`.
  2. *Repeated*: a Read, Bash, Grep, Glob or WebFetch result whose identical call (same name and
     input) ran again later with a successful result becomes
     `[Elided: repeated; the same call ran again later (tool call <id>); see that result.]`.
  3. *Trimmed*:  …

## Model context compaction budget — Switching to a smaller model

Source: specs/model-context-compaction.md § Switching to a smaller model

- Every applied switch (the model menu or `/model`, a submission or a guide that carries another
  model; not an execution-scoped model) records the model the context was built with. Several
  switches before the next turn keep the first one; switching back to it clears the record.
- When the next regular turn starts (after its `TurnStarted` event, before its first model
  request) the runtime estimates the context and compares it with the new model's limit: its
  window minus the output reserve and buffer, i.e. the automatic compaction threshold at 100%.
  When it fits, or the new model's window is unknown, nothing happens. When it does not fit and the
  previous model's window is larger, the runtime compacts with the previous model
  (`compactReason: model_downshift`, trigger `auto`, phase `pre_request`, so `PreCompact` hooks,
  the configured compaction model role and the compaction row with its size before and after work
  as for any automatic compaction). The new model then answers. If the summary still does not fit,
  or no larger previous model is available, the task's normal automatic compaction (with the new
  model) and reactive overflow handling apply, exactly as before. Automatic compaction turned off
  (`compact.enabled: false`) turns this off too.
- The desktop composer offers the choice before switching: when the task's reported context
  exceeds the chosen model's estimated limit, **Compact before switching to <model>?** shows both
  sizes; **Compact and switc …

## Model context compaction budget — Attached file budget

Source: specs/model-context-compaction.md § Attached file budget

Settings → Agent behavior → **Automatic compaction** has **Attached file budget (tokens per
message)**: empty (the default: attached text files are read as before, up to the Read limits) or a
whole number from 500 to 200,000. It bounds the text of files attached to one message:

## Model context compaction budget — Summary behind the compaction marker (row 2422)

Source: specs/model-context-compaction.md § Summary behind the compaction marker (row 2422)

Verification: `packages/ui/test/compactSummaryPanel.row2422.test.tsx` (when a marker opens, text not markup),
`apps/orvlet-cli/packages/bootstrap/test/v4-compaction-summary-marker.row2422.test.ts` (a real protocol agent: the
finished marker row carries the clean summary), `tests/fixtures/compaction-summary-marker-real-app.row2422.mjs` (the
source Electron app: `/compact`, open the marker, read the summary, close it, restart the app and open it again).
Not covered: the TUI transcript (its compaction line is unchanged).

## Model cost and budgets — Price

Source: specs/model-cost-and-budgets.md § Price

- Each model has an optional **Price (USD per 1M tokens)** in its settings (Settings → Models →
  edit model): **Input**, **Output** and **Cached input**. It is stored as `properties.price`
  (`{ inputPerMillion?, outputPerMillion?, cachedInputPerMillion? }`, each a non-negative number
  of US dollars per million tokens, at most 1,000,000) in the model's personal configuration
  (`manualProviderModelRules` in `provider_config.json`), next to `promptProfile`.
- Configurations without the field parse unchanged and mean "no price". Clearing every input
  removes the field. A price is never recommended, prefilled or restored by the recommended
  configuration; Restore recommended configuration removes it with the other manual values.
- Local models have no price unless the user enters one. The builtin catalog contains no prices.
- Only the user's own number is used; a price with no field set is the same as no price.

A price may also carry a **cache write** rate (`cacheWritePerMillion`, row 3118; Settings → Models → price
fields "Cache write", `cache_write` in an imported model metadata file). Prompt tokens the provider reports as
written to its cache are priced at it; when it is empty they cost the input rate, like cache read tokens
(`cachedInputPerMillion`, "Cache read") do. `computeUsageCostUsd` takes the split, and the runtime passes the
request's `cacheWriteTokens`.

## Model cost and budgets — Showing cost

Source: specs/model-cost-and-budgets.md § Showing cost

- **Turn**: the finished turn's footer shows the turn's cost next to its speed when at least one
  main-session request of the turn had a price; the tooltip adds `Cost $0.0123`. Turns of unpriced
  models show no cost in the footer (they are free or unknown), never `$0.00`.
- **Task**: the task header shows the task's cost (all requests recorded for the task, including
  compaction, titles, goal verification and advisor consultations, `specs/advisor-model.md`) when
  any of them had a price. The `/cost` command
  shows the task's tokens and cost by model. The header, the status bar and the context card's
  **Task cost** row show the task's total **with its subagents and workflow actors**: the task's own
  per-model usage plus every child row of the per-agent ledger (`summarizeTaskTotalCosts`); a host that
  reports no per-agent rows gives the task's own session only. The `/cost` panel keeps its per-model table
  for the task's own session and adds "Task total with its subagents and workflow actors: <cost>" under the
  **By agent** table. The figures come from the usage store (SQLite), so the same total is read after the
  agent process stops and starts again (`apps/orvlet-cli/packages/bootstrap/test/v4-agent-cost-restart.row2071.test.ts`).
- **Served-model warning** (ledger row 1872): when the task's recorded usage shows the server
  served a model other than the configured one (the same `servedModelIds` comparison as
  `/session`'s **Served model** above), the task header sh …

## Model cost and budgets — `/cost`

Source: specs/model-cost-and-budgets.md § `/cost`

`/cost` in the desktop composer opens a local panel for the current task; nothing is sent to the
model. It lists, per provider and model: requests, input tokens (with cached tokens), output
tokens and cost (`—` without a price), plus the task total and the goal budget when one is set.
The CLI terminal interface has its own command center and does not offer `/cost`.

## Model cost and budgets — Per agent

Source: specs/model-cost-and-budgets.md § Per agent

When the task started subagents or workflow actors that recorded requests, `/cost` also shows a
**By agent** table: the task's own session ("This task (main agent)") and each child session at
any depth (by `session.parent_id`, at most 16 levels), indented by depth, each with its own
requests, input tokens (with cached), output tokens and cost (`—` without a price, `≥` when some of
its tokens were unpriced). A child is labeled by its agent type and short agent id
("general-purpose · agent_5a2c752a", from the child runtime's recorded agent name), never by its
prompt. The rows come from the same usage store in one query (`queryTaskUsage` → `agents`, carried
in `v4/conversation/usage` and the task usage result as an optional `agents` array that older
hosts omit). The per-model table above it keeps covering the task's own session only; the child
sessions' requests appear only in their rows. Sessions that recorded no request are not listed.

## Model cost and budgets — Cache miss causes

Source: specs/model-cost-and-budgets.md § Cache miss causes

The `/cost` panel also lists the latest bounded cache miss facts for this task and its
child agents, with the physical request ID, serving model, recorded time and a likely cause.
The owning runtime persists the completed adapter observation with usage; the panel does not
recompute the cause. The four causes, unknown/older-Host behavior, 200-row limit, privacy
boundaries and additive migration/rollback are specified in `specs/prompt-cache-visualizer.md`.

## Model cost and budgets — `/session`

Source: specs/model-cost-and-budgets.md § `/session`

`/session` in the desktop composer opens a local **Session info** panel for the current task, with
the facts that were otherwise spread over the task menu, `/context` and `/cost` in one place:

- **Stored in**: the agent database file that holds the task's messages (`storagePath` in
  `v4/conversation/usage` and the task usage result, from the session store's own database path),
  with Copy. Orvlet keeps tasks in that SQLite database, not in one file per task; older hosts omit
  it and the panel shows `—`. For a remote workspace the path is on the remote host and is shown
  as "On the remote host: <path>".
- **Task ID**: the task's session ID, with Copy.
- **Messages**: the number of user prompts and assistant messages stored for the task, and their
  sum. An assistant message is one model response, so a turn that used tools has several. The
  agent counts them from its session store (`messageCounts` in `v4/conversation/usage` and the task
  usage result; older hosts omit it and the panel shows `—`): a user prompt is a stored
  message with `semantics.kind: "user_prompt"` from the real user; an assistant message is a stored
  `assistant_response` whose transcript is visible and that is not a composer shell row. Runtime
  notices, timeline markers, compaction summaries, private `!!` prompts and shell rows are not
  messages, and only the active branch counts (a rewound or edited-away branch does not). The
  agent reads the task's messages for this only when asked (`sessionDetails: true`, sent by
  `/session`); the ordinary usage read behind the cost badge and `/cost` does not.
- **Tokens**: input (with cached), output and requests of the task's own session, and the c …

In a remote workspace the remote host makes the requests with its own provider settings, so each
  line says **Sent by the remote host** and states nothing about locality. When the task has child
  agents (subagents, workflow actors) the row adds that they may use other models; their requests
  are not attributed to a provider here. When no request is recorded (a task older than the usage
  store's 30-day retention, or one that never reached a model) the row says so; older hosts that
  omit `models` show `—`. The row names endpoints only: it never states a hosted provider's data
  retention, safety review or confidential-computing terms, which Orvlet cannot verify.
- **Work offline**: this Mac's `offlineMode` setting (`specs/offline-mode.md`): "On" says that
  connections that leave this Mac are blocked and recorded in Settings → Privacy & network, "Off"
  that they are not blocked.
- **Retention** (ledger row 1357): how this Mac's configuration keeps the task, from the settings
  of the window's own Host (`useSessionStorageFacts`, `packages/ui/src/task-cost/sessionStorageDisclosure.ts`):
  - an ordinary task: "Kept on this Mac until you delete the task. Nothing deletes it
    automatically." (no automatic transcript deletion exists; deletion is `specs/task-history-deletion.md`),
    then the auto-archive setting (`taskAutoArchiveEnabled`, `taskAutoArchiveOlderThanDays`):
    "Auto-archive is off." or "Auto-archive moves it to Archived <days> days after its last change;
    a …

Nothing is sent to the model. A draft (no task yet) has no `/session`, and a CLI command of the
same name wins, as for `/cost`.

Verification (`/session`): `packages/ui/test/sessionInfoDialog.test.tsx` (the parsed command and the
rendered panel with the storage path, ID, message counts, tokens and cost; the endpoint of every
serving model on this Mac, the local network, the cloud, a forwarding gateway, the Orvlet Engine,
an unconfigured provider and a remote workspace; the child-agent note; the Work offline row; the
Retention and Encryption rows for plaintext, encrypted (with and without titles), key unavailable,
a running conversion, auto-archive, complete model input/output, a temporary chat, a remote
workspace and an unknown status; the open dialog reading this Mac's base services rather than
another Host's context services, including its auto-archive and encryption status),
`packages/ui/test/sessionDisclosureExportAgreement.row1357.test.tsx` (the served model with the
configured one as the secondary line; a path, home folder or hidden characters from an older or
remote host shown as "unknown model"; a served ID with a comma kept as one ID; the "On" encryption
scope; and that each field of the export comparison in `tests/fixtures/session-export-agreement.mjs`
fails on a disagreement),
`apps/orvlet-cli/packages/adapters/test/served-model.row1357.test.ts` (the reported model read from
an answer and from stream chunks; `file:` URLs, absolute, relative and home-relative paths, bare home
folders and variables reduced to a plain file name or dropped; format and control characters
removed; the 200-characte …

## Model cost and budgets — Goal budget

Source: specs/model-cost-and-budgets.md § Goal budget

- `/goal --tokens 200k --cost 2.50 <objective>` sets a goal with a token budget (`k` and `m`
  suffixes are thousands and millions) and a cost budget. Either flag may be omitted; `$` before
  the amount is accepted. The token budget is stored in the existing `token_budget`; the cost
  budget in `session_target.cost_budget_usd` (migration `0024_model_usage_cost`), and the cost
  used by the goal is the sum of recorded request costs of the session since the goal was set.
- After every model request of an active goal's turn the runtime compares the goal's usage
  (tokens accounted so far plus the running turn's tokens; cost as above) with the budget. When a
  limit is reached the turn stops through the runtime's own turn-failure path (the same path an
  external fault uses: the turn ends with a `TurnError` of type `budget_exceeded` and the message
  below), the goal becomes `budget_limited` and no continuation starts. The check runs inside the
  owning runtime, after the request's usage is recorded; it sends no command and does not touch
  owner/lease routing or CommandInbox admission.
- The goal's objective, its generated title and the goal chip in the conversation status panel never
  contain the budget flags: titles are generated from the objective without them, and a title
  stored by an earlier build that starts with flags is shown without them. The chip shows the
  budgets as separate metadata next to the title (`200K tokens · $2.50`); the goal projection
  (`GoalState.tok …

## Model cost and budgets — Acceptance

Source: specs/model-cost-and-budgets.md § Acceptance

1. A model with no price shows `—` for cost everywhere and never `$0.00`.
2. With a test price on a llama.cpp model, the turn footer, task header and `/cost` show
   tokens × price, including cached prompt tokens at the cached price.
3. A task that used a priced and an unpriced model shows the priced cost with `≥`.
4. A goal with a small token or cost budget stops mid-turn with the budget message.
5. Existing provider files, databases and automations from earlier builds load unchanged.
6. `apps/orvlet-cli/packages/bootstrap/test/v4-turn-data-queries.test.ts`: after two sessions of
   the real protocol agent with a scripted model, `v4/usage/stats` (the source of Settings → Usage)
   reports exactly the recorded requests: tokens by model (input and output sums of every agent
   and title request), the favorite model's share, per-tool call counts (Write, Edit, Read) with no
   errors, sessions, turns, a heatmap and the top tasks (each session's own tokens, the busiest
   first). `tests/usage-analytics.test.ts`: `queryAppUsage` over a migrated in-memory store counts a
   child session's tokens toward its top-level task, orders and limits the top tasks, keeps the
   range, and `buildAppUsageSnapshot` passes the rows through with the daily per-model history
   (`dailyModelUsage`, one entry per day of the range) that the cross-session token chart draws.

## Model cost and budgets — Usage attribution (row 1750)

Source: specs/model-cost-and-budgets.md § Usage attribution (row 1750)

- Facts: `usage_attribution` rows (`kind` = `skill`, `plugin`, `mcp`, `loop`, `always_on`; `name`; `session_id`; `turn_id`; `started_at`; `output_bytes`; `estimated_tokens`) written by the runtime next to `tool_usage`. A `Skill` call records `skill` (its name) and, for a qualified name `plugin:skill`, a `plugin` row; an `mcp__<server>__<tool>` call records `mcp` (the server); a turn started by a scheduled automation records `loop` (the automation id); a turn that sent always-applied instructions records `always_on` with a size estimate (characters divided by `ESTIMATED_TOKEN_CHAR_DIVISOR`). Recording failures never fail the turn.
- Rows per kind: `runs` (distinct session and turn pairs), `tokens`, `tokensPerRun` (tokens divided by runs, rounded) and `lastRunAt`. For skills, plugins, MCP servers and loops `tokens` are the model tokens of the turns in which the item appeared ("tokens in turns that used it"; one turn using two skills counts for both). For subagents the rows come from model requests of child sessions grouped by agent name (`runs` = child sessions) and `tokens` are exact.
- Cost drivers: `max-effort` (requests at reasoning level `max` or `xhigh`: count and tokens), `always-on-context` (turns that sent always-applied instructions: count and estimated tokens per turn, flagged when at least 2,000), `large-tool-results` (tool results of at least 100,000 bytes: count, with the largest tool names), `workflows` (row 2775: `Workflow` tool calls in the range and the model  …

## Model cost and budgets — Session explorer (row 2426)

Source: specs/model-cost-and-budgets.md § Session explorer (row 2426)

Settings -> Usage lists every chat of the selected range (`Sessions`, below Top tasks). The rows are the
`topTasks` of `v4/usage/stats`, now up to 200 per range (`APP_USAGE_TOP_TASK_LIMIT`); the Top tasks list
shows the first ten. Each row carries the chat title, folder, tokens (its subagents included), responses
(model requests), errors (`errorCount`: requests that ended in an error), the span from its first to its
last request in the range (`firstActiveAt` .. `lastActiveAt`) and cost. A filter box matches the title or
the folder (ignoring case), "With errors" keeps chats with at least one error, and the order is most
tokens, most recent or most errors. Everything is computed from `model_usage` and `session` on this Mac;
no message text is read and nothing is sent anywhere. Hosts from earlier builds omit `errorCount` and
`firstActiveAt`: errors then read as none and the span as a dash.

## Model cost and budgets — Usage view: model filter and Map to (rows 3118, 3119)

Source: specs/model-cost-and-budgets.md § Usage view: model filter and Map to (rows 3118, 3119)

The Usage panel (the status-bar usage chip and Settings → Usage in the classic layout) can change how models
are shown without changing the stored usage (`packages/shared/src/usage-model-view.ts`, setting
`usageModelView`; `UsageModelViewControls`):

- **Filter**: Show all models (default), Hide the listed models, or Show only the listed models. An entry is a
  model id, or `provider/model` to limit the name to one provider. Entries that are not usable (empty, a leading,
  trailing or doubled `/`, control characters) are ignored and listed as "Ignored, not a model name". The
  filter is judged on the model that made the requests, so a mapped model keeps its filter: hiding A hides A's
  usage even when A is mapped to B.
- **Map to**: each model row offers "Map to…" with the configured and recorded models. The model's tokens and cost
  then appear under the target's name and are re-priced with the target's price, cache read and write tokens at
  their own rates; a target with no price makes the moved tokens unpriced (the cost becomes a lower bound).
  Undo removes the mapping and the original row returns. A row that received mapped usage is marked
  `mappedFrom`.
- **Totals**: model rows, the cost total, the pie, the daily trend, the favorite model and the token and cache
  totals of the summary follow the view. Sessions, turns, tools, the heat map and per-project cost are not
  split by model and stay as recorded.
- **Set price**: an unpriced model row offers Set price, which opens Settings → Models where its price is entered.
- Usage is aggregated by the pair `(providerId, modelId)`, including the daily
  projection. Two providers serving the same model name remain separate until an
  explicit mapping combines them. A pro …

## Model Council — Council workspace

Source: specs/model-council.md § Council workspace

In the desktop main chat, `/council [--preset <id>] [prompt]` opens an
editable Council draft from a fresh composer or an existing chat. The
preset IDs are `decision`, `code-review`, `design-critique`, `red-team`,
and `custom`. An unrecognized preset flag stays in the editable prompt.
A bare command in a chat with messages seeds its prompt from the
conversation export. An explicit prompt takes precedence.
The originating session and workspace key are retained for **Send to chat**.
An agent-defined slash command with the same name takes precedence.
Attachments and context pins prevent app slash-command consumption as
for other composer commands. A recognized app command never reaches
the model, and a remote project shows a local-only warning.

## Model family health board (row 2918)

Source: specs/model-family-health-board-row2918.md § Model family health board (row 2918)

Settings → Model library → **Family health**. One page lists every model family with its newest trending checkpoints, what works,
the latest measured speed against each competing engine on this Mac, and any regression since the previous run. It is rebuilt each
time it opens from files in the board's **feed folder**; nothing is fetched and nothing leaves this Mac.

## Step family: original row 2981 — Evidence boundary

Source: specs/model-family-step-row2981.md § Evidence boundary

For GGUF-only installs without a separate HF tokenizer folder, the harness's opt-in `ggufTemplateReference` compares all four rendered template cases and token counts with the official pinned llama-server `/apply-template` and `/tokenize` endpoints before releasing the reference. It is a separate process using identical artifacts, not an independent template implementation. The Step manifest explicitly exercises reasoning and a 4096-token load window. A server that exits during startup fails promptly with retained stderr.

## Stable model fit ratings (row 2516)

Source: specs/model-fit-stable.md § Stable model fit ratings (row 2516)

The compatibility ranking in Settings -> Models rates a model from facts about this Mac that do not move: total memory,
processor, the engine's memory budget and whether the engine is available. `ModelCompatibilityRanking` therefore
computes the ranking from those three engine facts, not from the engine state object, which the supervisor re-creates
on every status poll. A rating is computed when the panel opens or an input really changes, and does not change or
flicker between polls. Test: `packages/ui/test/modelFitStable.row2516.test.ts`.

## Model Lab research library (ledger row 1613) — Goal and bounded slice

Source: specs/model-lab-research-library.md § Goal and bounded slice

Settings → Model library gains a **Papers** tab: a local research library for Model Lab. The user can
explicitly add a paper by arXiv ID, by Hugging Face paper URL, by a generic HTTPS URL, or from a local
PDF file. Orvlet stores the bibliographic metadata exactly as fetched or entered, the source URL, the
retrieval date, the license/terms exactly as fetched or entered, the SHA-256 of the stored file when
there is one, and extracted searchable text plus the user's notes. Papers can be listed, searched,
opened, annotated and linked to existing dataset, model, adapter and training-job records.

## Ordered model-library folders

Source: specs/model-library-folders.md § Ordered model-library folders

Settings → Model library offers Library folders: add a local directory, move it up/down, remove its
registration, or reveal it in Finder. These roots are read-only. The existing Models folder remains
the sole managed download/training/export destination; removing a root never deletes or moves files.
Unavailable volumes remain registered and show a scan problem while other folders remain usable.

When a chat or agent request fails Engine load with `model_not_found`, Host request authorization
reports the missing model directly instead of presenting it as a memory-admission refusal with
unverified provider alternatives. Using the Engine's read-only status, it tells the user when a
`library/<id>/…` folder ID is unregistered (pointing to Settings → Model library → Library folders
to restore `<id>`), when the registered folder's volume is unavailable, or which active Models
folder was searched for an `orvlet/…` model.

## Model library: multi-hub Browse and recommendations

Source: specs/model-library-multi-hub.md § Model library: multi-hub Browse and recommendations

This specification extends Settings → Model library. The desktop/engine ownership and download lifecycle remain defined by `orvlet-engine.md` (`specs/orvlet-engine.md`) and the standalone network boundary by `standalone-desktop.md` (`specs/standalone-desktop.md`).

## Model library ratings, sorting, and multi-facet filtering — Goal

Source: specs/model-library-ratings-sort-filter.md § Goal

Settings → **Model library** → **Library** lets the user compare, sort, and filter every local model the Orvlet Engine discovered on this Mac using deterministic 0–100 ratings, physical size and context metrics, and multi-facet filters, without network requests, fabricated scores, or extra backend state.

## Model lineage, model card and licence check (rows 2815 and 2816) — Model Library UI

Source: specs/model-lineage-and-card-rows-2815-2816.md § Model Library UI

Settings → Model library (`LibraryTab.tsx`) offers **Lineage & card…** in each installed model's action menu, opening `ModelLineageDialog.tsx`. The dialog loads `trainAndExport({ op: "modelLineage", model })` on demand, renders the topological derivation nodes (with SHA-256 digests, recipes, and measured scores), displays the generated model card, and offers explicit **Replay step** (`replayLineageStep`) and **Verify replay** (`verifyLineageReplay`) actions.

## Model request retries (row 2385) — Settings switch

Source: specs/model-request-retries.md § Settings switch

Settings → General → **Retry failed model requests** (default on). Off stores `modelRequestRetriesDisabled: true`. When the Host starts an agent it passes `ORVLET_MODEL_RETRY_MAX_RETRIES=0` (`packages/services/src/node.ts`, `resolveSpawnEnv`), so the agent makes one attempt and shows the failure at once. The setting is read at spawn, so it applies to agents started afterwards. An unusable stored value reads as retries on.

## Content-addressed model revisions — Background upgrade and backups (row 2666, 2026-11-02)

Source: specs/model-revision-store.md § Background upgrade and backups (row 2666, 2026-11-02)

- In Settings → Model library → Library, **Check now** explains why an engine is unavailable.
  Before checking, ask the engine supervisor whether the engine is available without launching it.
  When explicitly disabled, unsupported or absent, skip the automatic check without querying the
  library, scanning folders or writing a check timestamp. Show failures of an available engine.

- Main starts one upgrade check per runtime version, 20 s after launch (at most once a day), in
  `packages/desktop/src/main/orvletModelUpgradeScheduler.ts`. It reads each installed model's `.orvlet-model.json`
  repository/revision, reads the repository's current revision from the Hub, and starts `upgradeModel` for a model
  whose revision is older. No prompt or model is loaded. The result is persisted at `<data root>/model-upgrades.json`,
  shown in Settings → Model library → Library ("Model updates"), and "Check now" runs the same check on demand.
- `upgradeModel` downloads the new revision beside the installed copy and moves the model's link only after every file
  verifies; the previous revision directory stays under `<models>/.revisions` and `.previous-<folder>` names it.
- The same card shows the disk every unlinked revision uses and clears them (`clearModelBackups`: unlinked revision
  directories and the `.previous-*` markers that named them only). A rollback button points a model back at the
  revision its marker names; clearing backups makes that rollback unavailable, as the engine already reports.
- Offline mode refuses the check with the existing offline message; a Hub failure is recorded per model and leaves the
  installed files untouched.

## Model routing and review loops — Goal

Source: specs/model-routing-and-review-loops.md § Goal

Parallel `/review` reviewers with a consensus vote are specified in `specs/multi-agent-commands.md`
("/review"); named verification stages in `specs/task-loops.md` ("Ralph check").

## Model routing and review loops — Events, markers and privacy

Source: specs/model-routing-and-review-loops.md § Events, markers and privacy

- Session events (memory only, never stored in the transcript): `task_routing_changed`,
  `model_routed`, `model_refused`, `review_loop_result { kind: "advisor" | "self_critique" |
  "tool_call", outcome: "ok" | "concern" | "blocked" | "failed", summary, model, round?, usage?,
  costUsd? }`. The projection turns the last three into `timelineMarker` rows in the turn's work.
- Every review request is recorded in the usage store with its own query source and its model's
  price, so task totals, `/cost`, Settings → Usage and goal or automation budgets include it.
- Logs carry ids, rules, outcomes and counts only: never prompts, diffs, answers or notes.
- The system reminder `review_feedback` is per current turn and history-visible like hook context.

## Model routing and review loops — Failure semantics

Source: specs/model-routing-and-review-loops.md § Failure semantics

- A routed model that cannot be built is skipped for that step with a notice; the step runs on the
  task's model.
- No request in this document is retried automatically; no hidden network retries. Every review
  request (advisor review, tool-call review, self-critique) is made with a one-attempt budget
  (`ModelRetryBudget.Single`): the transport does not retry it either, and a failure is reported at
  once. Main-turn requests keep the provider's usual retry policy.
- Text sent to a review model (goal, messages, the final answer, tool input and diffs) goes through
  the approval reviewer's redaction and then the shared secret detector
  (`@orvlet/shared/secret-text-redaction`: `key=value`, `"key": "value"` and `key: value` secrets,
  token shapes, credentials in URLs, home-folder paths). This holds for every piece: the advisor
  brief (summary, tool lines, context), the review loops' own sections, the approval reviewer's
  prompt and the `/review` patches all use `redactReviewerText` / `redactReviewerString`, which
  apply both (`apps/orvlet-cli/packages/core/test/review-safety.test.ts` covers unquoted YAML and
  `.env` secrets in each).
- An advisor review that cannot run because the task has no advisor model, or the advisor model is
  no longer available, adds the notice "Advisor review skipped: …" instead of running silently.
- Reviewers may block or add concerns but never raise permissions, never answer approval prompts
  and never change the mode, tools or model.

## Training plan for this Mac (row 2808)

Source: specs/model-studio-plan-row2808.md § Training plan for this Mac (row 2808)

Settings → Model library → Train → New fine-tune shows **Plan for this Mac** beneath the memory estimate: predicted peak memory,
seconds per step and total time. `planTraining` (Main, read-only) computes it with `planTrainingJob`
(`packages/shared/src/train-and-export/studioPlanRow2808.ts`).

## Model surgery surface (rows 2786, 2789, 2793, 2792, 2791)

Source: specs/model-surgery-surface.md § Model surgery surface (rows 2786, 2789, 2793, 2792, 2791)

Status: Settings -> Model library -> Train -> "Model surgery" card. It gives the committed engines for weight-space merges
(`specs/model-merge-row2786.md`), layer stacking (`specs/layer-stack-row2789.md`) and ranked layer pruning
(`specs/layer-prune-row2793.md`) a user-facing surface. The engines are unchanged; this document covers only the path to them.

## Fast, deep and comparison model trio (ledger row 2616)

Source: specs/model-trio.md § Fast, deep and comparison model trio (ledger row 2616)

One action in Settings → Model library → Browse, **Set up all three**, prepares three local roles on the
Orvlet Engine. Each role has a recommended build and quantization and is selectable per task as an agent
profile (`specs/agent-profiles.md`). It reuses the Library's download path, the Orvlet Engine provider
template and Markdown agent profiles; no new provider, store or network path is added.

## Daily open coding model watch with a practical verdict (row 2302) — Daily fetch and job

Source: specs/model-watch-digest-row-2302.md § Daily fetch and job

- the Hugging Face model API, newest text-generation repositories first, keeping open coding models
  (`code`/`coder`/`dev`/`swe`/language names in the id or tags) modified within `--since-days`
  (default 7); each shortlisted model's metadata and repository tree give its licence, its
  safetensors (or smallest large GGUF) size and any numeric `model-index` benchmark;
- the GitHub release API for llama.cpp and MLX, keeping releases published within the window;
- a local `docs/model-coverage/watch-state.json` records which ids were already reported, so a later
  run reports only new ones and a day with nothing new writes no digest.

## Model watch, October 2026 (rows 2714–2717)

Source: specs/model-watch-oct-2026.md § Model watch, October 2026 (rows 2714–2717)

Settings → Model library → Browse lists models from the owner's October 2026 open-model watch beside the large-model entries. Facts (licence, task, size) were read from each Hugging Face repository on 2026-10-31 and live in `packages/shared/src/model-watch-oct-2026.ts`; nothing reads the network at run time.

## Model watch, October 2026 (rows 2714–2717) — maya2-native speech (row 2717)

Source: specs/model-watch-oct-2026.md § maya2-native speech (row 2717)

Settings → Voice shows a **maya2-native** card (`maya-research/maya2-native`, Apache-2.0, 5.1 GB; Assamese, Bengali, English, Gujarati, Hindi, Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil, Telugu; streaming; voice cloning). Cloning is described as off until the user ticks a consent box carrying the same statement as voice profiles ("I am the speaker in this recording and I consent to Orvlet creating a synthetic voice from it on this Mac."); the tick is kept for the window only and nothing is recorded. The card says plainly that no engine route synthesises with this model yet (mlx-audio has no maya3 architecture; the architecture also needs the Mimi codec), so there is no synthesis test and the row stays Partial.

## Skeletal-animation generation from a user-placed motion model (row 1454) — Product wiring (2026-10-18)

Source: specs/motion-generation-row1454.md § Product wiring (2026-10-18)

The Host reads the user-placed manifest from `~/.orvlet/motion/motion-model.json` through `createMotionGenerationAccess` (`packages/services/src/system/motionGenerationAccess.ts`) on the system service: `getMotionGenerationAvailability` (missing-model names `motion-model.json`; a placed-but-invalid manifest reports the named defect) and `generateMotionBvh` (admitted model only; returns the BVH text plus model name and licence). Nothing is downloaded and there is no model-free generation. Settings → Media → Create → Text to motion (`MotionGenerationSettingsGroup`, `useMotionGeneration` hook) shows the availability message verbatim and generates only when a model is placed.

## Skeletal-animation generation from a user-placed motion model (row 1454) — Placed model runtimes and glTF export (2026-10-24)

Source: specs/motion-generation-row1454.md § Placed model runtimes and glTF export (2026-10-24)

- `format: "orvlet-motion-runtime-v1"`: the same `name`, required `license`, `fps` and `joints`
  as the fixture format (`amplitudeDeg` is unused), plus `runtime: { command, args? }`. `command` is a
  path inside the folder that holds `motion-model.json`, either relative or absolute. A path that
  resolves outside that folder, or that is not an executable regular file, is refused with a named
  problem. `args` holds at most 32 strings.
- Generation (Host only, `motionGenerationAccess.ts`): the Host spawns `command args…` with no
  shell, the model folder as working directory, and an environment that keeps only `PATH`, `HOME`,
  `LANG` and `TMPDIR`. It writes one JSON request to stdin:
  `{ "protocol": "orvlet-motion-runtime-v1", "prompt", "durationSeconds", "fps", "frameCount", "joints": [names in manifest order] }`.
  It then reads one JSON response from stdout:
  `{ "frames": number[frameCount][3 + 3 × joints] }`, with rows in the BVH channel order (root
  X/Y/Z position, then Z/X/Y rotation in degrees for each joint in manifest order). The run is
  killed after 300 s or when stdout exceeds 64 MiB. A non-zero exit, a wrong frame or channel
  count, or a non-finite value is refused with the runtime's last stderr line (at most 500
  characters), and nothing partial is returned. Only one runtime run is in flight at a time; a
  second request is refused while one runs. Admission never starts the program.
- The result names the model and licence from the manifest, as the fixture …

## MTPLX depth auto-tune (`mtplx tune`, ledger row 505) — How Orvlet meets it

Source: specs/mtplx-depth-autotune.md § How Orvlet meets it

- **Measurement:** Settings → Local models → Orvlet Engine → **Tune MTP depth** runs the Engine's
  sweep on the loaded model: an MLX target with its MTP sidecar, or a GGUF loaded with its `nextn` MTP
  layers. Each trial uses one bounded synthetic prompt for every candidate (ordinary decoding and depths
  1–3 that the loaded head supports), with an unmeasured warm-up and fresh caches. The result dialog
  shows each candidate's median output tokens per second, every run's tokens, rate and duration, and
  whether its output matched ordinary decoding.
- **Choice:** the recommendation is the fastest candidate whose output matched ordinary decoding on
  every run; ties prefer ordinary decoding, then the shallower depth.
- **Persistence:** **Apply on next load** saves `mtpDepth` and its binding (`mtpTuning`: device
  fingerprint, model content identity, measured time) into that model's preset through the settings
  owner's atomic update. Presets are user settings, so the choice survives an app or Engine restart.
- **Invalidation:** when the preset is loaded on a different Mac (chip or memory size) or after the
  model's files changed, the Engine ignores the tuned depth, loads with ordinary decoding and reports
  the stale binding; tuning again replaces it.
- **Unsupported models:** a model without an active MTP head cannot be tuned (the Engine says so and
  nothing is saved), and a GGUF preset with `mtpDepth` on a model without MTP layers loads with ordinary
  decoding and reports …

## Multi-agent commands: /boost, /teamwork, /research, /review — Goal

Source: specs/multi-agent-commands.md § Goal

Four packaged commands put the existing multi-agent building blocks behind one line in the
composer. None of them adds a new engine: `/boost` is best-of-N attempts (`specs/attempts.md`)
with project checks and a comparing reviewer, `/teamwork` and `/research` are dynamic workflows
(`specs/dynamic-workflows.md`) written from a bundled skill, and `/review` is change review
(`specs/change-review.md`) for branches, commits and ranges with a ranked P0–P3 verdict.

| Command | Where it runs | Built on | Confirmation | Stop |
| --- | --- | --- | --- | --- |
| `/boost <task>` | desktop, local Git projects | attempts, walkthroughs, recipe check runner, workspace text generation | the Boost dialog (**Run N attempts**) | **Stop all** in the compare view |
| `/teamwork <goal>` | desktop and CLI | dynamic workflows (`CreateWorkflow`) | the workflow confirmation | the workflow's Stop |
| `/research <question>` | desktop and CLI | dynamic workflows, `WebSearch`, `WebFetch` | the workflow confirmation (see "Network approvals") | the workflow's Stop |
| `/review [--parallel \| --models …] [target]` | desktop, local and remote workspaces | change review (`workspace/reviewChanges`) | none needed: read-only reviewers (one by default, 2–3 with a flag) | **Stop** in the review dialog |
| `/moa <prompt>` | desktop, local and remote workspaces | workspace text generation, no tools (`specs/mixture-of-agents.md`) | the Mixture of agents dialog (**Run**) | **Stop** in the dialog |

## Multi-agent commands: /boost, /teamwork, /research, /review — Discovery

Source: specs/multi-agent-commands.md § Discovery

- `/teamwork` and `/research` are commands of the bundled `orvlet-guide` plugin
  (`commands/teamwork.md`, `commands/research.md`), with the skills `teamwork` and
  `deep-research` (`skills/teamwork/SKILL.md`, `skills/deep-research/SKILL.md`). They appear in the
  `/` catalog of the desktop and the CLI like `/workflow`, and are placed right after it.
- `/boost` and `/review` are desktop app commands (like `/cost` and `/context`): the `/` menu lists
  them with their argument hint when no CLI or custom command of the same name exists (a same-named
  command wins, as for `/side`). Choosing one inserts `/boost ` or `/review ` as text so the user can
  type the argument; sending it runs the command locally and nothing is sent to the model.
- Dynamic workflows disabled (`specs/dynamic-workflows.md`, "Availability"): `/teamwork` and
  `/research` are removed from the catalog and refused by name exactly like `/workflow`, and their
  skills are hidden with the `dynamic-workflows` skill. `/boost` and `/review` do not use workflows
  and stay available.

## Multi-agent commands: /boost, /teamwork, /research, /review — Prompt size

Source: specs/multi-agent-commands.md § Prompt size

`/teamwork` and `/research` need the workflow tools and the Skill tool, which Compact and Minimal
prompts do not offer. Sending either with such a model shows the same composer notice as
`/workflow` ("Workflows need Full prompt size for <model>.", **Use Full for this model**,
**Dismiss**) and sends the command only after the switch. `/boost` and `/review` need neither
(attempts run ordinary tasks; the reviewers are workspace requests with their own prompts), so they
run at every prompt size.

## Multi-agent commands: /boost, /teamwork, /research, /review — /boost

Source: specs/multi-agent-commands.md § /boost

`/boost <task>` with an optional `--attempts N` (2–4, default 2) anywhere before the task.

## Multi-agent commands: /boost, /teamwork, /research, /review — /teamwork

Source: specs/multi-agent-commands.md § /teamwork

`/teamwork <goal>` expands to a prompt that loads the `teamwork` skill and writes one
`CreateWorkflow` script with these phases:

`/boost` attempts are separate ordinary tasks (`specs/attempts.md`), not workflow actors: each runs
in the mode chosen in the dialog, Ask before changes or Edit automatically; Full access is never
offered and a set with any other mode is refused (`validateCreateAttemptSetRequest` in
`packages/shared/src/attempts.ts`).

## Multi-agent commands: /boost, /teamwork, /research, /review — /research

Source: specs/multi-agent-commands.md § /research

`/research <question>` expands to a prompt that loads the `deep-research` skill and writes one
`CreateWorkflow` script:

## Multi-agent commands: /boost, /teamwork, /research, /review — /review

Source: specs/multi-agent-commands.md § /review

`/review [target]` reviews committed history with the read-only reviewer and shows a ranked
verdict. Targets:

## Multi-agent commands: /boost, /teamwork, /research, /review — Review delivery

Source: specs/multi-agent-commands.md § Review delivery

Settings → Git → **Code review** chooses how `/review` runs (`gitWorkflow.reviewDelivery`, read field
by field like the other Git settings) and an optional **Review model** (`gitWorkflow.reviewModel`,
`provider/model`, the first `/` separating them; empty = the reviewer's usual model):

| Delivery | What `/review [target]` does |
| --- | --- |
| In the Review dialog (`dialog`, default) | As above: the read-only reviewer in the Review dialog. With a review model the one reviewer runs on it (`workspace/reviewChanges` `modelSelection`, refused like `--models` when it is not a configured, enabled model). |
| Inline (`inline`) | One turn in the current task. The Host resolves the target first (`getRevisionReviewDiff`; a bad target or an empty range is refused before anything is sent), then the task's dispatch sends `sendText` with a review message: "Review the <label> (`git diff <base>..<head>`, N files).", how to report findings (P0–P3, file and line, most important first, a closing verdict) and "Do not change any files and do not run commands that change the repository." The agent works with its normal tools and approvals. With a review model the turn carries it with `modelExecution: { selectionScope: "execution" }`, so that turn alone runs on the review model and the task keeps its own; such a turn starts only when the task is idle (the runtime refuses it otherwise). Without a review model the composer's model and mode are used. It needs an open task: in a new-task draft it is refused with a hint. |
| Detached (`detached`) | A separate review task in the same project: `createSession` with the same review message as its first input and, when set, the review model as the new task's model (`config.modelSelection` and `firstInput.modelSelection`). The new task ope …

## Multi-agent commands: /boost, /teamwork, /research, /review — Parallel reviewers and consensus

Source: specs/multi-agent-commands.md § Parallel reviewers and consensus

`/review` runs one reviewer by default. Two opt-in flags, placed before the target, run several
read-only reviewers at once (each a full change review with its own read tools and request limit):

## Multi-agent commands: /boost, /teamwork, /research, /review — Ranked verdict

Source: specs/multi-agent-commands.md § Ranked verdict

The verdict is computed from the priorities, not taken from the model: any P0 → **Blocking issues**,
else any P1 → **Changes requested**, else any P2 or P3 → **Approve with suggestions**, else
**No issues found**. The dialog shows the verdict, the count per priority, the reviewer's summary
and the findings ordered P0 → P3 (stable within a priority), each as the existing finding card
(priority badge, severity, title, body, lines) with **Fix** (sends the finding to the task that
opened `/review`, through the diff comment steer) and **Dismiss**. Revisions do not change, so these
findings are never stale. The Review pane's findings show the same priority badge and verdict line.

## Multi-agent commands: /boost, /teamwork, /research, /review — Failure semantics and privacy

Source: specs/multi-agent-commands.md § Failure semantics and privacy

Every error is plain English and shown where the command was used; nothing is retried
automatically. Commands, paths, statuses and counts may be logged; prompts, patches, check output,
fetched pages and findings are not. `/boost` and `/review` contact nothing but the chosen model
provider; `/research` contacts the search backend and the pages the user approved.

## Multi-agent commands: /boost, /teamwork, /research, /review — Verification

Source: specs/multi-agent-commands.md § Verification

- `packages/services/test/attemptCheckRanking.row1710.test.ts` (row 1710): real Git worktrees, the
  real recipe check runner in the real Seatbelt sandbox, four attempts (two correct with different
  change sizes, one wrong, one without its toolchain): exit codes and output recorded, the ranking
  2 (smallest passing), 1, 4 (not judged), 3 (failed), the checkout untouched and nothing applied,
  an attempt edited after its checks losing its verdict, exit 127 unjudged, program detection.
- `packages/services/test/boost.test.ts`: boost validation (checks count, one line, timeout range),
  the composed prompt, check detection (package managers, placeholder test script, other
  ecosystems, recipes), checks after a completed attempt only and one at a time, results and output
  tail, untrusted folder refusal, the bounded review prompt, answer parsing, discarding an
  ineligible recommendation, an invalid answer, Review again, Stop all (attempts, a running check,
  a running review) and restart recovery. `packages/services/test/attempts.test.ts` keeps passing.
- `packages/services/test/revisionReview.test.ts`: target parsing, the current branch with and
  without an upstream, a branch, a commit, a root commit, ranges, unknown and option-like
  revisions, empty ranges, binary files, per-file patches and a workspace in a subfolder.
- `tests/change-review-ranking.test.ts`: priority parsing and normalization, the severity fallback,
  the verdict, ranking order and the summary; merging pa …

## Multi-agent surface consolidation (row 3496) — Decision (2026-12-20)

Source: specs/multi-agent-surface-consolidation-row3496.md § Decision (2026-12-20)

| Legacy surface | Destination | Preservation rule |
| --- | --- | --- |
| `/boost` → `RunAttemptsDialog` (boost mode) | Review | `/boost` command, `--attempts` parsing, boost checks and comparing review unchanged; dialog still opens via the `run-attempts` evidence request. |
| `/review` → `RevisionReviewDialog` | Review | `/review` command, `--parallel` / `--models` flags, review-delivery settings (`dialog` / `inline` / `detached`) and the `workspaceKey + "\0revision:" + label` change-review store key unchanged. |
| `WorkbenchCouncilDrawer` (cache inspector, trajectory, egress/savings, presets, composer controls) | Council | Drawer tabs, keyboard handling and controller state unchanged. |
| Subagents settings / inspection (`SubagentsSection`, `SubagentLimitsSettings`, agent inspection) | Council | Settings section ids and saved subagent preferences unchanged; subagents are configured and inspected from the Council destination, not as a separate top-level surface. |
| `FleetCapacityPlannerCard` / PowerFleet routing | Fleet | Fleet capacity planning, lane selection and power/fleet status unchanged; the card is the Fleet surface, reachable from the Council drawer capacity tab and as a standalone Fleet surface. |
| Multi-agent slash commands in the composer (`multiAgentSlashCommands.ts`) | Entry points into Review / Council / Fleet | `/boost`, `/review`, `/moa`, `/teamwork` and `/research` keep their names, argument hints and parsing; each routes into one of the three destinatio …

## Multi-folder projects — Settings

Source: specs/multi-folder-projects.md § Settings

Settings → **Project folders** (`projectFolders`, agent capabilities, before Environments): the
main folder, each additional folder with its status (used, or "Not used: <reason>"), **Remove**, and
**Add** with a path field plus **Choose…** (local projects only). Save errors name the folder and the
rule. The page says where the list is stored and that project files cannot add folders.

## Persistent Multi-Model Comparison Chats

Source: specs/multi-model-comparison-chat.md § Persistent Multi-Model Comparison Chats

Superseded by `specs/model-comparisons.md`, which specifies the implemented feature: side-by-side comparisons with synchronized input and per-model histories, the blind arena with votes and reveal after the vote, and the local leaderboard with Elo ratings (Settings → Compare models).

## Native desktop edges (macOS) — 1. Edit menu

Source: specs/native-desktop-edges.md § 1. Edit menu

| Item | Shortcut | Implementation |
| --- | --- | --- |
| Undo, Redo | ⌘Z, ⇧⌘Z | roles `undo`, `redo` |
| Cut, Copy, Paste | ⌘X, ⌘C, ⌘V | roles |
| Paste and Match Style | ⌥⇧⌘V | role `pasteAndMatchStyle` |
| Delete, Select All | ⌘A | roles `delete`, `selectAll` |
| Find ▸ Find… | ⌘F | window command `findInTask` (moved here from View) |
| Find ▸ Find Next | ⌘G (macOS) | window command `findNext` |
| Find ▸ Find Previous | ⇧⌘G (macOS) | window command `findPrevious` |
| Spelling and Grammar ▸ Check Spelling While Typing | | checkbox bound to the app session's spell checker (`session.setSpellCheckerEnabled`; Electron's `toggleSpellChecker` role reads its state only from a window focused when the menu is built, so at startup it showed the wrong state) |
| Substitutions ▸ Show Substitutions, Smart Quotes, Smart Dashes, Text Replacement | | roles `showSubstitutions`, `toggleSmartQuotes`, `toggleSmartDashes`, `toggleTextReplacement` (macOS) |
| Speech ▸ Start Speaking, Stop Speaking | | roles `startSpeaking`, `stopSpeaking` (macOS) |

- macOS still appends AutoFill, Start Dictation and Emoji & Symbols to the menu titled "Edit".
- `findNext` / `findPrevious` are window-channel entries of `SHORTCUT_COMMANDS` without a
  default binding (in a browser on another OS, Ctrl+G is the file viewer's Go to Line). The
  menu items carry ⌘G / ⇧⌘G (`MACOS_MENU_DEFAULT_BINDINGS`) while the user has not bound the command
  and no other command uses the key; the Keyboard Shortcuts sheet shows them. Any binding set in
  Settings → Shortcuts replaces them. With the task's find bar open they move to the next or
  previous match (same as its arrow buttons); with it closed they open it, like Find….
- No item sets both a role and a click handler.
- Electron 41 exposes the standard macOS Edit roles above (`undo`, `redo`, `cut`, `copy`, `paste`,
  `pasteAndMatchStyle`, `delete`, `selectAll`, `showSubstitutions`, `toggleSmartQuotes`,
  `toggleSmartDashes`, `toggleTextReplacement`, `startSpeaking`, `stopSpeaking`); Electron has no
  built-in `transformations` role, while macOS supplies AutoFill, Start Dictation, and Emoji &
  Symbols on the menu titled "Edit" and Look Up runs through `webContents.showDefinitionForSelection()`
  in the text context menu.

## Native desktop edges (macOS) — 3. Help menu

Source: specs/native-desktop-edges.md § 3. Help menu

- **Keyboard Shortcuts** (⌘/, window command `showKeyboardShortcuts`, rebindable) opens a searchable
  sheet generated from `SHORTCUT_COMMANDS` and the user's effective bindings (the same labels and
  key formatting as Settings → Shortcuts; commands hidden there are hidden here). Each row shows the
  command and all of its bindings; unbound commands show "Not set". The search field filters by
  command name or key text; Escape closes. It links to Settings → Shortcuts to change bindings.
- **Troubleshooting ▸**
  - **Show Logs in Finder**: opens the app's log folder (`{appConfigDir}/logs`).
  - **Generate Diagnostic Report**: writes one text file to the export folder and reveals it. It
    contains the About snapshot (versions, OS, architecture), GPU feature status, whether hardware
    acceleration is on, display count and scale factors, process counts and memory, and the last
    200 lines of the Main log after the export redaction (`sanitizeSensitiveLogContent`) with the
    home folder shown as `~`. The redaction covers sensitive keys at any nesting depth (also in
    escaped JSON), `NAME=value` and `Header: value` pairs after the log line prefix, and well-known
    key shapes (`sk-…`, `ghp_…`, `github_pat_…`, `AIza…`, `xox…-`, `AKIA…`) wherever they appear
    (`tests/desktop-log-redaction.test.ts`). No settings values, provider data, task content or environment
    variables. It is never uploaded; the report says so in its first line.
  - **Disable GPU Acceleration…** /  …

## Native desktop edges (macOS) — 4. Actionable notifications

Source: specs/native-desktop-edges.md § 4. Actionable notifications

- **Approval needed**: **Approve Once** and **Deny** buttons (macOS). They map to the request's
  first primary one-time allow / one-time deny option (`resolvePermissionShortcutOption`). A
  notification never offers Full access, an "always" rule or a custom option.
- **Question** (a simple input request that accepts free text, is not sensitive, is not a plan
  approval and has no structured question form) and **Task finished**: a **Reply** field. A reply
  to a question answers it (`resolveInteraction` with `freeText`); a reply to a finished task is
  sent to it as the next message (`sendText`). Other questions have no reply field.
- The renderer decides which actions a notification offers (`actions` on the payload, validated by
  `taskNotificationPayloadSchema`); Main only renders them and rejects actions that do not fit the
  status (approve/deny only on `permission_request`, reply only on `elicitation_request` and
  `completed`).
- When the user acts, Main sends `orvlet:task-notification-action` `{ actionId, taskId, requestId?,
  action: "approve" | "deny" | "reply", text? }` (runtime-validated, reply at most 4000 characters)
  to the window that raised the notification, without focusing it. The renderer finds the task's
  workspace, takes the task's conversation lease through `V4PaneConversationProvider` (the Agents
  page path, routed by `workspaceIdentity?.trim() || workspacePath` and remote session id), waits
  up to 15 s for the snapshot and re-validates:
  - the pen …

## Native desktop edges (macOS) — 5. Menu bar extra (macOS) and system tray (Linux)

Source: specs/native-desktop-edges.md § 5. Menu bar extra (macOS) and system tray (Linux)

- Settings → General → **Show in menu bar** (`showInMenuBar`, default off, macOS and Linux desktop).
- On Linux the same setting is labelled **Show in system tray**. The tray item (StatusNotifierItem
  or AppIndicator, which needs a desktop with tray support) uses the app icon, because template
  images are not tinted there, and has no title text; its menu is the menu bar extra's menu.
- A template image (the Orvlet mark as a monochrome glyph, drawn at 18 pt for 1× and 2×) in the menu
  bar; when tasks wait for the user, their count is shown next to it.
- Its menu: **Waiting for You (N)** (showing the total count of waiting tasks across windows),
  **Running** and **Unread** sections (each at most 5 tasks, a task appears once, in that priority; when
  more than 5 tasks wait, a trailing `+M more waiting in Orvlet…` item opens Orvlet), or a disabled
  "No active tasks"; then **New Task**, **Open Orvlet**, and **Quit Orvlet**. Choosing a waiting task
  focuses its window and opens that exact task like a notification click so the user reviews and
  approves safely in Orvlet; the tray and Dock menus never bypass or auto-approve tool permissions.
  When a local Orvlet Engine model is resident, the tray tooltip also notes `Local: <model>`.
- Between the tasks and **New Task**, the Orvlet Engine section: its status line, downloads,
  **Unload Model**, **Start/Stop Orvlet Engine**, and while it runs the memory line, **Load Model**
  and **Recent Log** submenus, then **Engine Monitor…* …

## Native desktop edges (macOS) — 7. Window placement and login

Source: specs/native-desktop-edges.md § 7. Window placement and login

- The main window restores its last position as well as its size (`desktopWindowSize.x`/`.y`). The
  saved rectangle is used only when it overlaps a connected display's work area by at least 64 × 64
  points; it is then clamped inside that display's work area. Otherwise the window is centered on
  the primary display. A window restored as maximized uses the work area of the display it was on.
- Settings → General → **Open at login** (desktop): reads and writes the OS login
  item (`app.getLoginItemSettings` / `app.setLoginItemSettings({ openAtLogin })`). The OS is the
  only source of truth; nothing is stored in the settings file. On macOS 13+ a status of "requires
  approval" is explained under the switch ("Allow Orvlet in System Settings → General → Login
  Items"). Unpackaged development builds never
  register a login item: the row is disabled and says it is available in the installed app.
- On Linux, Electron has no login item API: the packaged app writes an XDG autostart entry,
  `$XDG_CONFIG_HOME/autostart/orvlet.desktop` (or `~/.config/autostart/`), marked
  `X-Orvlet-Autostart=true`, whose `Exec` is the AppImage file when running from one, else the app
  binary (`desktopLinuxAutostart.ts`). The entry's presence is the state. Turning the setting off
  removes only an entry Orvlet wrote. Development builds never write one.

## Native desktop edges (macOS) — macOS haptics and native task alert delivery

Source: specs/native-desktop-edges.md § macOS haptics and native task alert delivery

Settings → General → Desktop integration stores machine-local `hapticFeedback` (enabled
by default on macOS) and `timeSensitiveApprovalAlerts` (disabled by default). Main mirrors the
effective settings and validates IPC against the known AppKit haptic patterns. The app
requires a focused, unlocked window to play a detent. System Reduce Motion and Orvlet's Reduce
Motion preference both suppress feedback. A sent allow choice and a completed task use brief
detents independently of banner settings. Unsupported hardware and platforms can silently
leave feedback out.

## Half-size recurrent-state cache (row 2531)

Source: specs/native-recurrent-state-bf16-row2531.md § Half-size recurrent-state cache (row 2531)

Setting: Settings → Model library → "Keep recurrent-state caches at half size" (`orvletRecurrentStateBF16`, default off) →
engine option `recurrentStateBF16` → `NativeRecurrentCheckpoints.halfSizeState`. When on, each hybrid prompt checkpoint
(Gated DeltaNet / `MambaCache` states) keeps its float32 arrays as bfloat16 (half the bytes) and `restore` widens them back to
the layer's dtype. A restored request is then bfloat16-accurate: within tolerance of float32, not bit-identical (off keeps the
exact contract of "Qualified hybrid prompt reuse").

## Native sampling cache qualification — Qualified hybrid prompt reuse

Source: specs/native-sampling-cache-qualification.md § Qualified hybrid prompt reuse

- Layout: every cache layer is an exact `KVCacheSimple` (attention) or an exact
  `MambaCache` (Gated DeltaNet), with at least one of each; anything else records nothing.
  Only prompts the boundary forwards itself on the fixed-boundary-v4 schedule are recorded.
- Recording (`NativeRecurrentCheckpointRecorder`): after the forward that ends each of the
  last two complete step-size chunks before the prompt's end, and after the prompt's final
  forward, the boundary keeps references to the recurrent layers' convolution and recurrent
  state arrays. MLX arrays are immutable values and a held array is never donated to a later
  update, so a reference is an exact copy of the state at that position.
- Keeping: after generation the recurrent layers are set back to the prompt-end state and
  the attention layers are trimmed to the prompt, so the kept cache holds exactly the prompt
  (every layer reports the prompt length as its offset). The entry keeps the prompt-end
  state (the cache's own) and the complete-chunk checkpoints the Phase 1 ladder selects
  (Tail-1, Tail-2, an optional `sys+tools` pin and geometric anchors, plus the checkpoints a
  resumed request inherited; "Universal Bit-Exact Prefix Checkpointing" below); the checkpoints are
  reserved with the raw row (`rowBytes`), and a refused reservation drops the entry as for
  any cache.
- Reuse: an identical prompt replays the raw row with the prompt-end state. A changed prompt
  resumes at the latest checkpoint at or before  …

## Native sampling cache qualification — DFlash 2 text-turn reuse on a paired vision load

Source: specs/native-sampling-cache-qualification.md § DFlash 2 text-turn reuse on a paired vision load

A media-free text turn on a vision-loaded Qwen3.5/3.8 with a DFlash 2 draft is served
by the paired text container (the language loader under another name), matching the
MTP and plain routes, instead of the vision container whose `MLXVLM.Qwen35` identity
made `NativeDFlashGeneration` drop prefix reuse. Routing through `pairedTextContainer`
keeps reuse active under the `/paired-text` key.

## Original T5 text tools in Model library

Source: specs/native-t5-text-tools.md § Original T5 text tools in Model library

This bounded app-path proposal exposes the existing owner-only `/v1/seq2seq/generate` route in Settings → Model library → Text analysis. It adds no model acceptance or general chat-provider promise. Existing BERT, DistilBERT and ELECTRA controls and their separate checkpoint choice remain available.

## Network proxy and custom root certificate — Behavior

Source: specs/network-proxy.md § Behavior

Settings → Privacy & network carries three fields, all blank by default:

## Network proxy and custom root certificate — Settings controls for the four routing settings (row 1909, 2026-10-31)

Source: specs/network-proxy.md § Settings controls for the four routing settings (row 1909, 2026-10-31)

Settings → Privacy & network shows the four settings under the proxy fields, all off or blank by
default; they are saved like the proxy fields and apply after a restart (the same saved hint):

## Neural speech synthesis

Source: specs/neural-voice-synthesis.md § Neural speech synthesis

> **Status:** implemented in the Orvlet Engine and the desktop (Settings → Voice, Read aloud and
> voice mode). Real-model acceptance needs the model the user downloads; see "Verification".

## Neural speech synthesis — Model licences and acceptance

Source: specs/neural-voice-synthesis.md § Model licences and acceptance

- The TTSKit code above is MIT. The model weights are a separate matter, from two repositories:
  - `argmaxinc/ttskit-coreml` (the Core ML conversion Orvlet downloads) states **no licence** at the
    pinned commit: the Hugging Face API for that revision
    (`https://huggingface.co/api/models/argmaxinc/ttskit-coreml/revision/065712357592bc0d194cf7cd91852c5cde3eb1b8`,
    checked 2026-10-18) returns a `cardData` with no `license` field and no `license:` tag. Under
    `HubLicense` that is category `unknown`, which requires the user's acceptance; its acceptance key
    is `none` (the stated id, or `none` when none is stated).
  - The weights are a conversion of Qwen's Qwen3-TTS 1.7B custom-voice model. The upstream repository
    `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` states **Apache-2.0**
    (`https://huggingface.co/api/models/Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` returns
    `cardData.license: "apache-2.0"` and a `license:apache-2.0` tag, checked 2026-10-18). The
    tokenizer repository `Qwen/Qwen3-0.6B` likewise carries a `license:apache-2.0` tag.
  - The upstream Apache-2.0 statement does not change what the conversion repository itself states,
    so Orvlet does not treat the conversion as permissive. Both facts are shown to the user.
- Settings → Voice shows this licence state next to **Download** before anything is fetched: the
  conversion repository states no licence, and the upstream Qwen weights are Apache-2.0. The user's
  explicit Download action carries the acc …

## Neural speech synthesis — Model and network boundary

Source: specs/neural-voice-synthesis.md § Model and network boundary

- TTSKit and its model are optional. No model is bundled, selected, loaded, fetched, or updated at
  startup. A speech request never causes a model download.
- The supported model is the **Qwen3-TTS 1.7B custom-voice** variant from the public
  `argmaxinc/ttskit-coreml` repository (component folders `qwen3_tts/<component>/12hz-1.7b-customvoice/<variant>/`
  with TTSKit 1.1.0's default variants), plus the tokenizer files (`tokenizer.json`,
  `tokenizer_config.json`, and `config.json` when present) from `Qwen/Qwen3-0.6B`, which TTSKit uses
  as the Qwen3-TTS tokenizer. Argmax documents the model as macOS-only and approximately 2.2 GB. It is
  required for style instructions, so it is the only neural model. Until it is installed and
  validated, neural speech is reported as unavailable; nothing falls back to Apple Speech or
  another model.
- Settings → Voice → Neural voice shows **Download** with the model name, the expected size and the
  licence state above. Only that user action starts a download, and it carries the licence
  acceptance described in "Model licences and acceptance". The Engine downloads with its own Hugging Face client
  (`HubClient`), not TTSKit's downloader, so the transfer uses Orvlet's proxy and certificate
  settings and has no hidden retries: it lists both repositories at **pinned commits**
  (`/api/models/<id>/revision/<sha>?blobs=true`, refusing an answer for any other commit):
  `argmaxinc/ttskit-coreml` at `065712357592bc0d194cf7cd91852c5cde3eb1b8`  …

## Neural speech synthesis — Settings and migration

Source: specs/neural-voice-synthesis.md § Settings and migration

- Keep `readAloudEngineVoice` as the existing Apple voice preference. Do not reinterpret or migrate
  its stored value to a neural voice.
- `readAloudEnginePitch` (integer semitones, `-12`–`12`, absent means `0`) is the pitch Read aloud
  and voice mode send with an Orvlet Engine voice, Apple or neural. Settings → Voice shows it next to
  the engine voice. An invalid stored value is dropped, not clamped into a different pitch.
- `readAloudVoiceSource`: `system` (absent means `system`) or `neural`. `neural` makes Read aloud and
  voice mode speak with the neural model; `system` keeps today's path (the Orvlet Engine Apple voice
  when one is chosen, else the window's system voice).
- `readAloudNeuralVoice` (one of the speaker ids; absent means `ryan`) and `readAloudNeuralEmotion`
  (one of the emotions; absent means `neutral`). Invalid stored values are dropped.
- The default remains the current local Apple voice path, so upgrading never downloads a model or
  changes spoken output. Choosing **Neural voice** before the model is installed is allowed; speaking
  then fails with the unavailable-model error rather than switching voices.
- Controls use existing Settings → Voice components and the `text-ui-*` typography scale. All new
  interface and error text is English.

## Neural speech synthesis — Apple Personal Voice (opt-in)

Source: specs/neural-voice-synthesis.md § Apple Personal Voice (opt-in)

- **Setting**: `readAloudAllowPersonalVoice` (boolean, default `false`), exposed in **Settings → Voice → Read aloud** as **Include Apple Personal Voice**.
- **Explicit authorization**: Enabling the toggle calls `AVSpeechSynthesizer.requestPersonalVoiceAuthorization` explicitly through the desktop Host/Engine route (`POST /v1/audio/personal-voice/authorize`, loopback/local caller only). Disabling or leaving the toggle off never requests authorization and omits Personal Voices from `/v1/audio/voices` and `/v1/audio/speech` playback (`NativeSpeechSynthesis.render`).
- **Live propagation**: `allowPersonalVoice` flows through `EngineOptions` (`hello` and `configure`) into `EngineSpeechHost` and `NativeSpeechSynthesis`, updating the voice list immediately without restarting the engine.

## Next-edit locations across dependent files — Host operation `nextEditLocations` (`ICodeMapService`, channel `code-map`)

Source: specs/next-edit-suggestions.md § Host operation `nextEditLocations` (`ICodeMapService`, channel `code-map`)

- Request (runtime-validated, `packages/shared/src/code-map.ts`): `{ workspace: { workspacePath,
  workspaceIdentity? }, path (absolute inside the project, or relative to it), changedLines:
  int ≥ 1 [≤ 2,000], removedNames: string[≤ 50] (identifier syntax, ≤ 200 chars), limit?: 1–50
  (default 20) }`.
- Answer: `{ status: "ok", symbols: [{ name, kind, line }], locations: [{ path (relative, "/"),
  absolutePath, line, column, symbol, preview (the line, trimmed, ≤ 160 chars) }] }` or `{ status:
  "unavailable", message }` for: no built code map ("Build the code map in Settings → Code map to see
  where else a change is needed."), a file that is not in the code map, a remote project.
- **Changed symbols.** Definitions of the file in the built index that other files can name
  (exported top-level definitions and members, `definitionKey`) whose `line` is in
  `changedLines`, or whose name is in `removedNames`; at most 10, in line order. A removed name that
  is not a definition of the file in the index (the index was refreshed after the rename) still
  counts when another indexed file imports this file and has a matching reference or stored import
  binding.
- **Locations.** For each changed symbol, other indexed files that reference its key (the name, or
  `.name` for a member) or reach it through a stored direct import binding; the edited file itself
  is excluded. Candidate files are ordered by indexed reference count. Each file is read again (at
  most 1 MiB, the code map's s …

## Questions that do not block the turn — Unanswered blocking questions

Source: specs/non-blocking-questions.md § Unanswered blocking questions

A blocking `AskUserQuestion` that nobody answers does not wait forever by default. Settings →
General → **Continue without my answer after 5 minutes** (`askUserQuestionAutoResolutionEnabled`)
is on by default (decided 2026-10-20, row 1622; see `specs/settings-structure.md` for how
stored values are kept). While it is on, the Local Host's interaction registry arms each new
`AskUserQuestion`: after a 60-second hidden grace the question panel and the sidebar badge show a
countdown, and at five minutes the question resolves exactly once with empty answers. The agent
continues on its own judgment and the step stays marked **No answer; continued automatically**.
The question panel shows its countdown only in the final minute; the registry's persisted state
carries the full timeline. The persisted tool part keeps only the model text
(`ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT` in `@orvlet/shared`), and the transcript reads that
exact text as "no answers" so the marker survives reload. The blocking `AskUserQuestion` is a
Full-profile tool; Compact and Minimal sessions do not offer it, so they have nothing to arm.

## Notification center — Entries

Source: specs/notification-center.md § Entries

- Every task notification this window's renderer raises is recorded: **Task finished**, **Task
  failed**, **Approval needed**, **Question** (including plan approval), pull request watch
  notices (`specs/pull-request-watch.md`) and the task notifications of automation runs (an
  automation's task reports finished or failed like any task).
- The single recording point is `deliverTaskNotification(platform, payload, { source })`
  (`packages/ui/src/notification-center/taskNotificationDelivery.ts`); every renderer caller that
  used `platform.showTaskNotification` goes through it. It records first, resolves per-event
  delivery policy (`deliverWhenActive`, `playSound`, `soundChoice`, `dockBounce`) from stored
  notification preferences, and asks the platform to show the system notification (whose focus and
  level routing in Main is unchanged, `specs/tool-approvals.md`). The Web platform
  (`packages/web/src/webTaskNotification.ts`, wired in `packages/web/src/main.tsx`) honors
  `deliverWhenActive` (delivering even while `document.hasFocus()` is true when explicitly set),
  `playSound`, and `soundChoice` (playing bundled `"default"` or `"classic"`, falling back native
  choices to `"default"`, and staying silent when `playSound === false` or `soundChoice === "none"`).
- An entry is `{ id, taskId, kind, source, title, body, createdAt, read, requestId? }`, with `kind`
  one of `completed`, `failed`, `permission_request`, `elicitation_request` and `source` one of
  `task`, `pullReq …

## Notification center — Interface

Source: specs/notification-center.md § Interface

- A bell button in the window's top bar (next to back/forward) with an unread count badge (1–99,
  then `99+`). Its accessible name is "Notifications, N unread".
- **Window ▸ Notifications** (desktop menu) and the command palette entry **Show Notifications**
  run the `openNotificationCenter` window command. Its default shortcut is ⇧⌘K / Ctrl+Shift+K, which
  no other command, menu item or composer binding uses (checked by the shortcut conflict test); it is
  rebindable in Settings → Shortcuts and listed in the Keyboard Shortcuts sheet.
- The panel is a popover listing entries newest first: an icon for the kind, the title, the body
  (two lines), the relative time and an unread dot. Clicking an entry marks it read and opens its
  task exactly like a notification click (`requestOpenTaskFromNotification`, the same handler the
  platform click uses). **Mark all as read** and **Clear** are in the header; an empty list says "No
  notifications yet".
- Opening the panel does not mark entries read; the user decides. A second bell click, an outside
  click or Escape closes it. The shared popover trigger handles pointer dismissal and toggling in
  one event sequence; an outside pointer-down must not close the panel and then immediately reopen
  it in the bell's click handler. Its hover hint is suppressed while the panel is open, so Escape
  dismisses the panel on its first press. The existing notification store remains the single owner.

## Work offline and the outbound connection audit log — The switch

Source: specs/offline-mode.md § The switch

- `offlineMode` in the desktop settings file (`~/.orvlet/v2/setting.json`, or under
  `ORVLET_DESKTOP_HOME_DIR`). Two places change it: **Settings → Privacy & network → Work offline**
  and the app menu item **Work Offline** (a check mark). There is no other owner: every process
  reads the file.
- Every Orvlet Node process installs the guard at start (`packages/shared/src/node/offline-guard.ts`):
  Main (`processLabel` `main`), each window's Local Host (`host`) and every agent and plain CLI
  process (`agent`, in `apps/orvlet-cli/packages/cli/src/main.ts` before anything else runs). The
  guard reads the file once before the process connects anywhere (Main passes its state to the Host
  in `ORVLET_OFFLINE_MODE` until the Host's own read), watches the settings folder and follows a
  change within moments, without a restart.
- A change is applied, never retried: a refused request fails with `EOFFLINE` ("Orvlet is working
  offline, so connections outside this Mac are blocked. Turn off Work offline to connect."), and no
  component retries it later.
- A saved on value is valid at cold start. The network guard adopts it before connecting;
  Main refreshes native menus only after Electron is ready. The existing ready bootstrap
  reads the current setting for its first menu; no early session access or extra queue is needed.

## Work offline and the outbound connection audit log — Feature availability (row 2785)

Source: specs/offline-mode.md § Feature availability (row 2785)

Settings → Privacy & network → Work offline lists what works with a local model and what is unavailable while the
switch is on (`packages/shared/src/offlineFeatureMatrix.ts`; the list follows the enforcement table above). It shows
"What works when you work offline" with the switch off and "What works right now" with it on. Works: chat and agent
tasks with a local model, agent file/shell/git tools, Orvlet Engine models, memory and on-device search, dictation,
computer use, Model Studio on local models, the built-in browser on localhost. Unavailable: cloud providers, web search
and fetch, model search and downloads, remote projects, Engine LAN sharing, connectors/GitHub/remote MCP, internet pages
in the built-in browser, update checks.
Verification: `packages/shared/test/offlineFeatureMatrix.row2785.test.ts` (ids, groups) and
`tests/fixtures/offline-main-flows-real-app.row2785.mjs` (real app, Work offline on, scripted loopback model: a chat
turn, a Bash tool that writes a file, a refused outside connection, the Settings list, and an audit log without an
allowed non-loopback connection).

## Work offline and the outbound connection audit log — Audit log

Source: specs/offline-mode.md § Audit log

- Every guard appends to `network-audit.jsonl` next to the settings file, one JSON line
  `{ time, process, pid, host, port?, decision }` per decision, with host and port only (no path,
  query, header or body). Refused connections are always recorded; allowed ones only while
  **Record every outbound connection** (`networkAuditLog`) is on. The same host, process and decision
  is recorded at most once a second. The file starts over beyond 2 MB (the previous one is kept as
  `.1`). Blocked attempts inside a child's Seatbelt profile are refused by the kernel and are not
  in this log.
- The fetch of a default marketplace catalog (`specs/plugin-sources.md`, "Default marketplaces")
  appends an entry with `marketplace` (the `owner/repo`), host `github.com`, port 443 and decision
  `allowed` even while **Record every outbound connection** is off. While Work offline is on that
  fetch is not started, so no entry (allowed or blocked) is written for it.
- **Settings → Privacy & network → Work offline** shows the switches and the newest 200 entries
  from this Mac's Host (`ISystemService.getNetworkAudit`).

## Work offline and the outbound connection audit log — Verification

Source: specs/offline-mode.md § Verification

- `tests/offline-guard.test.ts` (a child process with the guard, real Seatbelt on macOS, real
  bubblewrap on Linux, where the child's LAN and loopback `curl` are refused too): fetch to
  this Mac's LAN address and a DNS lookup fail with `EOFFLINE`; loopback works; a child `curl` to an
  RFC 5737 address is refused by the profile before sending anything; refusals are in the audit
  file and allowed connections are not; turning the switch off in the file restores the network
  without a restart.
- `tests/offline-seatbelt-dns.test.ts` (macOS only, real `sandbox-exec` with
  `buildOfflineSeatbeltProfile`): a child's `getaddrinfo` of an outside name fails, `localhost`
  still resolves, a TCP connect to an RFC 5737 address fails with `EPERM`, and a loopback HTTP
  server still answers.
- `tests/offline-guard-gaps.test.ts` (a child with the old marker in its environment): the marker
  is gone from its environment and never reaches a grandchild; its children are wrapped whether
  they inherit the environment or carry `ORVLET_OFFLINE_SELF_GUARDED=1`; only a registered exact
  spawn is exempt, and only once; a child `curl` cannot connect; resolver queries (callback,
  promise and `Resolver` forms), `lookupService`, UDP `connect`, a send
  on a connected UDP socket and a custom lookup that answers `localhost` with the LAN address all
  fail with `EOFFLINE` and are recorded. Nothing leaves the Mac even if the guard fails.
- `apps/orvlet-cli/packages/bootstrap/test/offline-mode.test.ts`  …

## Work offline and the outbound connection audit log — Private inference on this Mac

Source: specs/offline-mode.md § Private inference on this Mac

- **Disclosure.** `/session` (`specs/model-cost-and-budgets.md`) shows where the task is stored
  (**Stored in**), every provider and model that served the task's requests with its endpoint
  (**Model requests**, naming the model the server reported it served, with the configured model as
  a secondary line when they differ: "On this Mac (127.0.0.1:port)", "On your local network", "Cloud", "Not
  configured on this Mac" or, in a remote workspace, "Sent by the remote host"), whether Work
  offline is on, and this Mac's configured transcript **Retention** (kept until deleted or deleted on
  close for a temporary chat, auto-archive, how model input/output records are kept) and
  **Encryption** (off, on with or without titles, key unavailable, a conversion; model input/output
  records are never encrypted). It never states a hosted provider's retention or encryption.
  Settings → Privacy & network shows the connection log.
- **Storage scope.** Everything a private task writes stays under the data directory of the run
  (`ORVLET_DATA_BASE_DIR`/HOME): the agent database, the model input/output rollout, logs, the
  plugin cache and the active copy of the built-in provider catalog. The standalone CLI reads its
  packaged catalog where it is installed (which may be read only) but keeps the active copy, its lock
  and its watcher under `<data>/.orvlet/v2/runtime/provider/`; nothing is created next to the
  packaged file.
- **No remote fallback.** Work offline does not change the sessio …

Verification: `tests/fixtures/offline-private-inference-real-app.mjs` (parity row 1357). It needs
llama.cpp's `llama-server` (`ORVLET_TEST_LLAMA_SERVER`, default `/opt/homebrew/bin/llama-server`)
and a chat model already on this Mac (`ORVLET_TEST_PRIVATE_GGUF`); it downloads nothing. It starts
`llama-server --offline` on a free loopback port, launches the app (the packaged app when
`ORVLET_PACKAGED_EXECUTABLE` names its executable) with an isolated HOME, the mock keychain,
`offlineMode: true`, `networkAuditLog: true` and that server as the only provider, and samples
the sockets of the app's process tree with `lsof` every 200 ms. It requires that the local model
received the chat request and its answer appears in the task; that every audit entry, allowed or
refused, is loopback and the model's port is among the allowed ones; that no sampled socket left
loopback; and that `/session` shows the task stored under the isolated HOME, only the local
provider under **Model requests**, the GGUF file name llama-server reported as the served model
(with "Configured as fixture-model" below it), "On this Mac (127.0.0.1:port)" for it, Work offline
on, and no fallback notice. It writes `receipt.json` and screenshots of the answer and the
disclosure next to the run's HOME.

Headless verification under a kernel profile: `scripts/verify-private-inference-seatbelt.mjs
--model-file <GGUF>` runs the built CLI (`orvlet --prompt`) inside `sandbox-exec` with a profile that
allows only loopback connections (the DNS resolver socket is refused, so no name lookup can leave the
Mac) and only file writes inside one declared scope directory, with llama-server serving the model in
a loopback-only profile. A self-check first shows that the profile refuses an outside write and an
outside connection. Three runs, each with its own HOME under the scope: a real local model answers a
request that carries a random canary (no audit entry and no sampled socket outside loopback, no
JavaScript write attempt outside the scope, the canary stored only under the scope); a local model
that answers 429 `insufficient_quota` with a fallback on another machine, Work offline on (the runtime
logs `model.fallback.skipped` with the offline reason, no connection attempt, no switch); and the same
with Work offline off as a control (the runtime switches and the guard audits the attempt, which the
kernel profile refuses). After the answer run, the same HOME exports the answered task with the built
CLI's `/export --format bundle` (`--resume <session>`, the same profile; the request also carried a
synthetic `sk-proj-…` key and a `/Users/…` path): the export run makes no model request and no
connection outside loopback and writes only inside the scope; the bundle is mode 0600, holds the
reque …

## Ollama Cloud sign-in and account status — Cloud inference failures

Source: specs/ollama-cloud-signin-v153-row-625.md § Cloud inference failures

| Ollama response | Orvlet failure |
| --- | --- |
| 401 from a local or private-network Ollama server whose body carries a `signin_url` on `https://ollama.com`, or whose error message is `unauthorized` in any letter case (native `{"error":"Unauthorized"}`, or `{"error":{"message":"Unauthorized",…}}` on the OpenAI-compatible `/v1` API) | `ollama_cloud_sign_in_required`: not retried; the message says the Ollama server is not signed in and names **Settings → Model settings → Ollama Cloud account → Sign in** and `ollama signin` |
| 402, 403 or 429 whose error message names a subscription, usage, upgrade or plan (for example "This model requires a subscription or extra usage credits…") | `ollama_cloud_plan_or_usage_limit`: rate-limited reason, not retried, Ollama's own message is shown |
| anything else, including a 401 from Ollama's hosted API (an API-key refusal), a 401 with another message, a plain 429, a non-JSON or oversized body | unchanged; the shared classification applies |

## Ollama custom model editor (v153 row 1100) — Scope

Source: specs/ollama-custom-model-editor-v153-row-1100.md § Scope

Settings → Local models offers an editor on Ollama chat-model rows. The user composes an Ollama
Modelfile from that already-installed model, reviews the generated text, and explicitly packages it
as a new, uniquely named model on the same Ollama server. The editor includes an optional system
prompt, repeated stop sequences, and the numeric `PARAMETER` fields represented by the existing
Ollama Modelfile serializer. The form draft belongs to the open editor and is discarded on cancel.

## Ollama Modelfile presets — Scope

Source: specs/ollama-modelfile-presets.md § Scope

Settings → Local models → Orvlet Engine → Presets is the editor and durable owner for the Engine's
model defaults. It can import and export the subset of Ollama Modelfile data that Orvlet represents;
it does not create an Ollama model. `POST /api/show` renders the effective Engine preset for the
requested model or alias.

## Ollama multi-GPU layer allocation — Product boundary

Source: specs/ollama-multi-gpu-layer-distribution-v153-row-1102.md § Product boundary

Orvlet's desktop package targets Apple Silicon Macs. The local Apple GPU and CPU share unified
memory, and Orvlet does not expose per-device GPU layer placement controls for its local engine.
`/doctor` reports the shared-memory constraint; it is not a GPU placement settings surface.

## Ollama server limits (row 626) — Goal

Source: specs/ollama-server-limits-row-626.md § Goal

Ollama reads `OLLAMA_NUM_PARALLEL`, `OLLAMA_MAX_LOADED_MODELS` and `OLLAMA_MAX_QUEUE` only from its
environment when `ollama serve` starts, and its API reports none of them. Orvlet therefore cannot
read or change the limits of an Ollama server someone else started. Instead, Settings → Local
models can start `ollama serve` itself, on the user's click, with the limits the user chooses, and
show the values Ollama reported at startup. Providers that use that server can then copy its
parallel limit into their **Parallel requests** field, so the subagents, workflow actors and
attempts of one agent process that would exceed it wait in Orvlet instead of in Ollama's queue
(see "Concurrency cap for provider requests" for what this does not cover).

## Ollama server limits (row 626) — Concurrency cap for provider requests

Source: specs/ollama-server-limits-row-626.md § Concurrency cap for provider requests

- A provider whose base URL is `127.0.0.1:11434` or `localhost:11434` gets **Read from server**
  answered from Main's status while Orvlet's server is running: the value Ollama reported for
  `OLLAMA_NUM_PARALLEL` (else the value Orvlet passed), with the message "Ollama reports
  OLLAMA_NUM_PARALLEL=N (requests each loaded model serves at once)." (or "Orvlet started this
  Ollama server with OLLAMA_NUM_PARALLEL=N …" when Ollama printed no configuration). The user saves
  it as before. When neither is known (empty field and no report, or a reported 0) the field is not
  filled and the message says so. This needs the desktop bridge and a provider of this Mac's Host;
  a remote Host's provider is asked through that Host.
- The saved **Parallel requests** value is enforced by the existing per-provider slot gate
  (`specs/local-model-agent-aids.md`, "Parallel request slots"): subagents, workflow actors and
  attempts beyond the limit wait in Orvlet with **Waiting for a free slot**.
- **What the cap does not cover.** The slot gate is per process and excludes the main session's
  own turns (so a conversation can always continue and a turn waiting on its own subagents cannot
  deadlock). The agent runtime of each window's Host and the Host's attempt scheduler count
  separately. So with a main turn running next to subagents, with several windows, or with an
  attempt next to an agent run, more requests than `OLLAMA_NUM_PARALLEL` can reach Ollama at once;
  those wait in Ollama's own  …

## oMLX One-Click Integrations Specification

Source: specs/omlx-one-click-integrations.md § oMLX One-Click Integrations Specification

> **Superseded.** This planned design was replaced by `specs/agent-launchers.md`, which is implemented:
> Settings → Coding agents → **Use a local model** launches, sets up (with preview, backup and
> Restore) and checks other coding agents against a model on this Mac or the local network. The
> earlier text described files and services that never existed and is not kept.

## First-install setup profiles (row 2432) — Behaviour

Source: specs/onboarding-setup-profiles-row-2432.md § Behaviour

- **Where the choice lives.** Settings → Model library → Train's **Install profile** card is the only
  place to choose a profile. The two profiles are:
  - **Chat only** — no extra components (0 MB). This is the reading when no choice is stored.
  - **Chat and training** — the optional Python training set (`mlx-lm` and its pinned packages), about
    324 MB installed. The size is computed from the same `TRAINING_ADDON_PACKAGES` constants the
    Python add-on card uses, rounded up to whole MiB, so the shown number cannot drift from what is
    installed.
- **Welcome dialog.** Until the calm retune (2026-12-13) the first-run welcome card also showed
  **Choose a setup profile**. It no longer does: the card only says, in a footnote, that training
  tools can be added later in Models (omitted in hosts without local training). Showing or leaving
  the welcome card writes no `orvletSetupProfile` value, so a fresh install keeps the absent value,
  which reads as Chat only, and nothing is installed or defaulted on the user's behalf.
- **Persistence.** Choosing a profile writes `orvletSetupProfile` (`chat` or `chat-training`) through
  the ordinary settings service. An absent or invalid stored value reads as `chat` and does not
  reset other settings. The choice records intent only: selecting Chat and training never starts a
  download, `pip`, or a process.
- **Adding training later.** Settings → Model library → Train starts with an **Install profile** card
  that shows the stored p …

## First-run onboarding and tips — Runtime and first local model (row 2377)

Source: specs/onboarding.md § Runtime and first local model (row 2377)

- The **runtime** page of the same dialog (`view: "runtime"`) opens from the welcome card's
  **Use an API key** row (under **More options**) and from the Your Mac step's **Use a cloud model**, defaulting to
  **Cloud or custom provider** (`"other"`) so cloud/API-key users are never dropped onto a local
  engine default. `requestOnboardingDialog("runtime")` defaults to **Orvlet Engine**
  (`"engine"`). The dialog still closes and records
  `settingsSyncFirstRunPromptHandled` by any close or handoff route; nothing is gated, so chat is
  never blocked.
- **Runtime page.** The user chooses **Orvlet Engine** (built-in local runtime, downloads models
  on demand), **Ollama** (an Ollama server the user already runs or starts from Models → Local
  models) or **Cloud or custom provider** (cloud provider with API key or custom endpoint,
  configured in Models → Model settings). Choosing does not change settings or start anything.
  When **Cloud or custom provider** is selected, an actionable **Open Model settings** button closes
  onboarding cleanly (recording first-run completion) and navigates directly to **Models → Model
  settings** (`modelProvider`). When **Ollama** is selected and continued, an actionable **Open
  Local models** button closes onboarding cleanly and navigates directly to **Models → Local
  models** (`localModels`).
- **Model page (first-run stream rank 24).** For the Orvlet Engine the page shows the same
  memory-fitted first-model card as first run (`FirstModelS …

## First-run onboarding and tips — Welcome wizard: agent check and project import (row 3197)

Source: specs/onboarding.md § Welcome wizard: agent check and project import (row 3197)

The welcome card's **Set up agents and projects**, and `/welcome`, open a two-step wizard in the
same dialog (`WelcomeWizard`). It is skippable at any point: **Skip for now** or the close button
records `settingsSyncFirstRunPromptHandled` and imports nothing.

## First-run onboarding and tips — Agent readiness and the prefilled terminal

Source: specs/onboarding.md § Agent readiness and the prefilled terminal

- **Agents.** Claude Code, Codex and Pi are checked through the existing terminal-agent catalog
  (`IAgentLauncherService.listTerminalAgents`, the same source as Settings → Coding agents →
  Run in a terminal). Readiness is exactly what Orvlet can verify without reading an agent's
  credentials: whether the exact command the terminal will use resolves on this Host. Orvlet
  never reads an agent's credential file and never claims a sign-in it cannot see.
- **Commands.** A missing agent gets its exact install command (`npm install -g
  @anthropic-ai/claude-code`, `npm install -g @openai/codex`, or `npm install -g
  @earendil-works/pi-coding-agent`); an installed agent gets the agent's own sign-in/launch entry
  (`claude`, `codex login` or `pi`). The catalog's install and login hints are shown beside them.
- **Terminal.** **Open terminal** opens a workspace terminal whose prompt is prefilled with that
  command (`initialInput` in the existing terminal side pane). The command is written to the PTY
  without a newline; Orvlet never executes it. The user presses Enter. A request with no workspace
  shell handling says so instead of pretending it opened.

## First-run onboarding and tips — Verification

Source: specs/onboarding.md § Verification

- `packages/services/test/welcomeWizard.row3197.test.ts` (synthetic agent homes only): discovery
  groups by recorded `cwd`, lists a git repository first, reports missing roots, defaults only
  recent projects; import caps a 250-message conversation at 200 messages, leaves source bytes
  identical, turns Pi tool calls into inert entries, and a second import creates zero tasks. It
  also proves the newest 200-session whole-import bound across two projects (240 sessions: 200
  start, 40 are reported truncated) and that `cancelImport` stops an in-flight two-session import
  after the session already in progress.
- `packages/services/test/welcomeWizardAdapter.row3197.test.ts`: the real task-service adapter
  over Host-chosen synthetic roots discovers one project from Claude Code, Codex and Pi, imports
  it through the existing task-bundle owner, and creates imported-history tasks with the
  200-message cap.
- `packages/ui/test/welcomeWizard.row3197.test.tsx`: installed/missing readiness rows and their
  exact sign-in/install commands, terminal request payload, 30-day default selection, import
  summary with the truncation note, Skip calling close, Cancel import calling the Host with the
  same import id while the import is unresolved, unmounting (dialog X/Escape) doing the same, and
  the whole-import session-bound notice.
- `packages/ui/test/welcomeTerminalPrefill.row3197.test.tsx`: the real TerminalSession prefill
  write boundary sends `claude` with no newline/CR exactly once, …

## Open source licenses viewer (row 3130)

Source: specs/open-source-licenses.md § Open source licenses viewer (row 3130)

Settings → About (the "What's new" page) lists the third-party packages shipped with Orvlet so a user
can read each licence without leaving the app and without a network.

## Open-weight fonts — Goal

Source: specs/open-weight-fonts.md § Goal

Settings → Appearance → Interface → Fonts and colors provides an offline type specimen gallery and
a local font library. The default interface remains System sans at 14 px. Previously saved font
identifiers keep their meaning.

## Hosted Responses tools and background responses (row 1499) — Retention

Source: specs/openai-responses-hosted-tools.md § Retention

Background records expire 24 hours after creation by default. Settings → Local models → Orvlet Engine
→ **Background response retention** saves a whole number of seconds from 60 to 604,800 through the
app settings service. Main supplies `orvletEngineBackgroundResponseTTLSeconds` in the Engine hello
options. The setting takes effect when the Engine next starts and sets the deadline for new records.
Existing records keep their recorded deadlines. Invalid or unsaved input leaves the saved preference
alone. Expiry stays deterministic: a
non-terminal record read, cancelled or reconciled after its deadline becomes `expired` with its
partial output.

## Stateless Responses turns and provider-bound reasoning items — Acceptance

Source: specs/openai-responses-stateless-reasoning.md § Acceptance

- `apps/orvlet-cli/packages/adapters/test/openai-stateless-reasoning-row1537.test.ts`: the
  recorded stream through the real adapter, the reasoning parts written to and read back from a
  reopened session database, the next request's exact item, order and `store: false`; every
  removal reason; no change without the option; a refusal fails once.
- `apps/orvlet-cli/packages/adapters/test/replayOrderingAndResponses.row3321.test.ts`: explicit
  `include: ["reasoning.encrypted_content"]` for stateless reasoning models (including custom/new
  model IDs such as `gpt-6`), omission for non-reasoning models and non-stateless providers,
  multi-segment encrypted-content retention, dangling trailing reasoning removal, and preservation
  of binding isolation and visible refusal without silent retry.
- `apps/orvlet-cli/packages/core/test/microcompact.test.ts`: the protected current turn.
- `tests/openai-responses-stateless-websocket-built-cli-rows1537-1498.test.ts`: the built agent
  over stdio against the Responses fixture (HTTP and WebSocket): tool round trip, agent restart and
  resume, model switch and back, `/compact`.
- Not covered locally: a live OpenAI account (owner step: run the built-agent test against
  `https://api.openai.com/v1` with a reasoning model and Response storage Off, and confirm the
  provider accepts the replayed items after a restart).

## Orvlet Brain: a local MCP server for project memory, scars and session checkpoints (rows 2960, 2961, 2971)

Source: specs/orvlet-brain-mcp.md § Orvlet Brain: a local MCP server for project memory, scars and session checkpoints (rows 2960, 2961, 2971)

`scripts/brain-mcp/server.ts` is a local stdio MCP server, built to `scripts/brain-mcp/dist/server.mjs`
(`node scripts/build-brain-mcp.mjs`). The user adds it in Settings → MCP (or the CLI config) like any other server;
Orvlet bundles no server of its own, changes no tool approval and makes no network call except `brain_ingest_pr`, which reads GitHub only when it is called. Any model that can call
MCP tools can use it. It is the first caller of the pure cores `@orvlet/shared/project-brain`,
`@orvlet/shared/scar-memory` and `@orvlet/shared/agent-sessions` over `@orvlet/shared/graph-memory`
(`specs/graph-memory.md`, `specs/project-brain.md`, `specs/scar-memory.md`).

## Orvlet Engine API keys (named keys and agent keys)

Source: specs/orvlet-engine-api-keys.md § Orvlet Engine API keys (named keys and agent keys)

| Kind | Format | Issued by | Scopes | Store |
| --- | --- | --- | --- | --- |
| Named key | `orvlet-key-<16 hex id>-<64 hex>` | the user, Settings → Model library → Engine → API keys | `inference`, `models:read`, `mcp` and/or `media` (both with a bound project, `specs/engine-api-mcp-tools.md`, `specs/local-video-endpoint.md`), optional expiry | `{home}/.orvlet/v2/engine-api-keys.json`, hashes only |
| Agent key | `orvlet-agent-<64 hex>` | Main, one per launched agent (`specs/agent-launchers.md`, "The Orvlet Engine (agent keys)") | `inference` and `models:read` | `{home}/.orvlet/v2/engine-agent-keys.json`, sealed |

## Orvlet Engine API keys (named keys and agent keys) — Settings

Source: specs/orvlet-engine-api-keys.md § Settings

Settings → Model library → Engine → **API keys** (`EngineApiKeysCard`, below Share on the local
network):
- **Create key**: name, scopes, expiry. The new key is shown once with **Copy**, and a note that it
  will not be shown again.
- The list shows name, prefix, scopes, created, last used, expiry and **Revoke**, which asks for
  confirmation.
- **Fixed port**: a switch and a port field. The gateway address in use is shown when the engine runs.
- The endpoint to copy is `http://127.0.0.1:<gateway port>/v1`.

## Orvlet Engine: inline audio input — Model and processing contract

Source: specs/orvlet-engine-audio-input.md § Model and processing contract

- Audio is accepted only when the loaded MLX model was loaded through the VLM loader and is either
  `model_type: gemma4_unified` whose on-disk `config.json` contains a nonempty `audio_config`, or
  `model_type: gemma4` whose `audio_config` is the `gemma4_audio` conformer tower (see "Gemma 4
  conformer audio"). The model must also expose usable audio token IDs. A Gemma 4 text/vision model
  without one of those audio configurations, or any model loaded through the text loader, refuses
  audio.
- The pinned `mlx-swift-lm` revision includes `LMInput.audio` and the `Gemma4Unified` audio embedder,
  but its `Gemma4UnifiedProcessor` and `Gemma4MessageGenerator` do not prepare `UserInput.audios`.
  Orvlet owns the adapter: it decodes the request to mono float PCM at 16 kHz, packs fixed-size
  sample chunks into `LMInput.ProcessedAudio`, and expands one private placeholder into the matching
  audio token positions after the shared chat template renders.
- The placeholder is found in the rendered prompt's tokens. A byte-pair tokenizer may merge its
  surrounding newlines with the template's own text (Gemma's tokenizer turns the template's newline and
  the placeholder's newline into one token), so when its standalone tokens do not appear verbatim the
  engine finds the one token span whose decoded text contains the placeholder, re-tokenizes the text
  before and after it, and expands only the placeholder. Zero or several occurrences are refused.
- The reference Gemma 4 Unified featu …

## Native BERT text tasks — Text analysis controls

Source: specs/orvlet-engine-bert-tasks.md § Text analysis controls

Settings → Model library → Text analysis exposes word prediction and sentence
relationship as separate choices. The user chooses an existing checkpoint through
`IPlatformService.selectDirectory`; the existing settings service persists only
`orvletBertTaskModel`. The texts, task choice, word count and results remain transient.
Existing profiles and unrelated settings are preserved. Returning to another tab
or closing the page cancels this panel's owned request and discards transient state.

## Orvlet Engine: prompt cache keys, cache control, saved caches, reasoning control and parsers — 2. Cache statistics and clearing

Source: specs/orvlet-engine-cache-and-reasoning.md § 2. Cache statistics and clearing

- `GET /v1/cache/stats` answers
  `{object: "orvlet.cache_stats", enabled, model, format, cacheMode, maximumEntries, entries, tokens,
  bytes, requests, hits, misses, hitRate, reusedTokens, promptTokens, partitions: [...], slots:
  {count, bytes, maximumCount, maximumBytes}}`.
  - `entries`, `tokens`, `bytes`: the kept caches now (bytes are the key/value bytes the governor
    reserved for them, from the model's cache shape and precision).
  - `requests`, `hits`, `misses`, `reusedTokens`, `promptTokens`: MLX chat requests since the engine
    started. A hit reused at least one cached token; `hitRate` is hits ÷ (hits + misses), null
    before the first lookup.
  - `partitions`: up to 64 partitions (most recently used first) with `{id, retained, tokens, bytes,
    lastUsedAt, requests, hits, misses, reusedTokens, promptTokens}`. Counters are statistics and
    survive a clear; `retained`/`tokens`/`bytes` describe the kept entry.
  - No prompt text, token id, key or salt appears in the answer.
- `POST /orvlet/cache/clear` (JSON body at most 4 KiB; empty body or `{}` clears every partition;
  `{"prompt_cache_key"?, "cache_salt"?}` or `{"partition": "<id>"}` clears one) answers
  `{object: "orvlet.cache_clear", cleared, tokens}`. Unknown fields are 400.
- `POST /orvlet/cache/partitions/{id}/clear` clears one partition by id (MTPLX-style per-session
  clear; `{id}` is `default` or `pc-` + 16 hex). Saved slots are not touched by any clear.
- Clearing never waits for a running reque …

## Orvlet Engine: prompt cache keys, cache control, saved caches, reasoning control and parsers — Shared cold KV blocks (row 2237)

Source: specs/orvlet-engine-cache-and-reasoning.md § Shared cold KV blocks (row 2237)

- `NativeColdKVBlocks` cuts the cache along its token axis into blocks of 512 tokens. Each block is
  a standard prompt-cache file (`savePromptCache`, one `KVCacheSimple` per layer holding that
  block's keys and values) named by the SHA-256 of the model/cache identity (model identity, cache
  mode, runtime, cache layout) plus the block's own token ids and per-layer geometry (without the
  token count). Two turns of one conversation therefore reuse the blocks of their shared prefix;
  two models or cache configurations never share one.
- A block file that already exists is not written again. Turn 2 of a 16K-token conversation writes
  only the appended block(s) and the small manifest.
- The snapshot path itself becomes a metadata-only safetensors **manifest** carrying the usual
  metadata (so metadata-only reads, expiry and `diskState` keep working) plus `orvlet.coldBlocks`
  (format, identity, layer count, token count, block size and the ordered block hashes). The last
  block carries the prompt-boundary state exactly as a whole snapshot does.
- Blocks live in `{stateDirectory}/blocks`, a sibling of `prompt-cache-tier`, so the store's
  file listing, quotas and expiry never treat a block as a snapshot. Blocks no live manifest
  references are removed at engine start (`EngineModelHost.expireColdSnapshots`).
- Restore loads the block files, concatenates each layer's keys and values along the token axis,
  checks the total token count and cache layout, reserves the cache with t …

## Orvlet Engine: prompt cache keys, cache control, saved caches, reasoning control and parsers — Encrypted cold snapshots (opt-in)

Source: specs/orvlet-engine-cache-and-reasoning.md § Encrypted cold snapshots (opt-in)

Settings → Model library → **Encrypt saved prompt caches** (`orvletPromptCacheEncryption`, off by
default; shown under **Save prompt caches to disk**). It seals every automatic cold-tier snapshot
with authenticated encryption before it reaches the disk. It changes nothing about which requests
are eligible, the quotas, LRU, clears or restores; only the bytes on disk and the key lifecycle.

## Orvlet Engine: prompt cache keys, cache control, saved caches, reasoning control and parsers — Opt-in 8-bit key/value cache with 32-value groups (row 2267)

Source: specs/orvlet-engine-cache-and-reasoning.md § Opt-in 8-bit key/value cache with 32-value groups (row 2267)

- **Off by default.** The profile's default stays `kvPrecision = .float16`; 8-bit is chosen per
  load (`kvBits: 8` on the control channel, or `kvPrecision = "int8"` in a saved profile). No
  automatic promotion, tuner suggestion or preset ever turns it on.
- **Grouping.** 8-bit (and 4-bit) keys and values are stored by the pinned
  `QuantizedKVCache`/fused quantized attention with one half scale and bias per group. The default
  group is **32** values when the attention head divides by 32 (the row's "half scale per 32
  values"), otherwise the smallest of 64 and 128 that divides it. A load may request
  `kvGroupSize: 32 | 64 | 128`; a width that is not one of those or does not divide the head is
  refused with `unavailable_capability`, never replaced silently. The resolved group is part of the
  cache mode (`lab-kv-int8-g32-v1`), so a prompt cache produced under one group is never reused
  under another. Memory pricing charges the group's half scales and biases; when a profile names a
  coarser group than 32 the estimate keeps the 32-value metadata, which can only overstate it.
- **Numerics.** Codes are MLX's affine 8-bit codes; MLX refines the scale so one edge of each group is exact,
  so a value is within one quantization step of its code (and the unit fixture stays under 2%
  RMS), and the fused quantized attention (scores and output read the packed words
  and per-group scales, not a dequantized history) stays within 3% RMS of the float32 reference on
  the unit fixture …

## Orvlet Engine compiled graph cache — Load option (default off)

Source: specs/orvlet-engine-compiled-graph-cache-row-1111.md § Load option (default off)

- Engine control `load` parameter and saved `NativeLoadProfile` field. A profile saved without it decodes as off.
- Saved engine presets (`EngineModelPreset.compiledGraphs`); a preset load takes it from the preset only.
- Shared schemas: the load request, the runtime preset and the load options; loaded-model status reports `compiledGraphs: true`.
- Main forwards it on `load`.
- Settings → Local models → load options and the preset editor show a "Compiled graphs (MLX)" switch. The loaded-model details list "compiled graphs".

## Core ML embedding side model (parity row 1122) — Scope

Source: specs/orvlet-engine-coreml-embedding-row1122.md § Scope

The Engine may use a locally installed Core ML sentence encoder for the embedding model the user
chooses in Settings → Model library → Use for embeddings. This gives small embedding and
bi-encoder rerank requests a path that allows CPU and Apple Neural Engine work while excluding the
GPU. It does not move MLX language-model prefill, decoding or speculative drafting to the Neural
Engine; MLX does not expose that execution path.

## Core ML embedding side model (parity row 1122) — Compute policy and report

Source: specs/orvlet-engine-coreml-embedding-row1122.md § Compute policy and report

The llama.cpp-compatible `/embedding` body remains a JSON array; it carries the same summary in
`X-Orvlet-Embedding-*` response headers so its established body shape is preserved.

## DeepInfer techniques on Apple Silicon (rows 1691, 1692, 1693, 1694) — Behavior

Source: specs/orvlet-engine-deepinfer-rows-1691-1694.md § Behavior

- Prompt encoding keeps a boundary between template text and message content. Template-inserted
  special tokens map to their ids. Message content, tool arguments, tool results, documents and
  file text are encoded with special-token parsing off, so a control-token spelling becomes ordinary
  tokens. The ordinary segments are tokenized independently and concatenated in order, which is
  exact for BPE tokenizers at segment boundaries that are template boundaries.
- Jinja templates are handled without changing the renderer (swift-jinja for MLX, the pinned
  llama.cpp template engine for GGUF, and the isolated renderer for edited templates), by a sentinel
  render. Only when a guarded string (message content, reasoning, tool call names, arguments and
  ids, tool results, tool descriptions and parameter schemas; never `role` or `type`) spells a
  control token, the prompt is rendered twice: once as before (B) and once with every such
  occurrence replaced by one control token that B does not contain (the sentinel, A). Both
  spellings are single added tokens, so every other text tokenizes identically. A and B must have
  the same length and agree everywhere except where A holds the sentinel; there B holds the control
  token the content spelled, and that position is replaced by the spelling's ordinary tokens. Any
  other difference means the template transformed content (trimmed, rewrote, tested or moved it):
  the check is repeated without assistant history (whose reasoning mar …

## DeepSeek-V4.1 tool schema rendering and DSML parallel tool calls (row 2462) — Vision refusal boundary

Source: specs/orvlet-engine-deepseek-v41-dsml-tools-row-2462.md § Vision refusal boundary

- Neither `deepseek_v4` nor `deepseek_v41` is registered as a vision family (`NativeModelFamilies.vision` excludes both), so non-vision DeepSeek-V4/V4.1/V4-Flash checkpoints always load through `.language` with `supportsVision == false` and `acceptsImages == false`, even if a checkpoint folder carries `vision_config` or `processor_config.json`.
- Image inputs sent to a non-vision DeepSeek-V4/V4.1/V4-Flash checkpoint are refused honestly at every boundary with a 400 error (never silently dropped):
  - `EngineVisionLoader.checkImages` (`unavailable_capability` -> HTTP 400 on `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, and `/apply-template`).
  - `NativeChatInput.userInput` (`unavailable_capability` -> HTTP 400 when a DSML request carries user or tool-result images).
  - `DeepSeekV41Chat.render` / `DeepSeekV41Encoding.normalized` (`invalid_input` -> HTTP 400 when raw message dictionaries contain `image`/`image_url` blocks or the image placeholder token).

## Orvlet Engine: two-Mac tensor-parallel decoding of one model (row 1633) — Settings surface

Source: specs/orvlet-engine-distributed-tensor-parallel-row-1633.md § Settings surface

Settings → Model library → Engine has a **Tensor parallel (two Macs)** group. It is reached through `useTensorParallel` (UI) and `IPlatformService` (`getTensorParallelState`, `startTensorParallel`, `stopTensorParallel`, `sendTensorParallelPrompt`, `runTensorParallelBaseline`), with no repository or runtime import in the UI.

## Orvlet Engine: distributed MLX tensor communication (v153 row 1187) — Ring groups in Settings (2026-10-20 closeout)

Source: specs/orvlet-engine-distributed-thunderbolt-v153-row-1187.md § Ring groups in Settings (2026-10-20 closeout)

Settings → Model library → **Engine** → **Ring group** is the explicit setup surface. It calls Main through `IPlatformService` (`getMlxRingState`, `runMlxRingCommand`, `onMlxRingStateChanged`); the renderer keeps only the projection Main sends.

## Orvlet Engine: beyond-256K Flint context with a confirmation (row 2200) — UI confirmation (row 2200)

Source: specs/orvlet-engine-flint-context-row-2200.md § UI confirmation (row 2200)

Settings → Local models → Orvlet Engine offers 256K and 512K only when the trained window or explicit native extension reaches them. Choosing one opens a
confirmation that names the recommended 262,144-token (256K) limit and the 524,288-token (512K) ceiling; only the confirmed choice sends
`acknowledgeBeyondRecommendedContext: true` with the load. Choosing a standard context clears the acknowledgement. Pure model and tests:
`packages/ui/src/settings/local-models/engineRuntimeShared.ts` (`engineContextChoices`, `contextChoiceNeedsConfirmation`, `engineLoadRequest`)
and `packages/ui/test/engineExtendedContext.row2200.test.ts`. The Electron dialog itself is not run in this lane.

## Orvlet Engine: beyond-256K Flint context with a confirmation (row 2200) — Tokenizer-sized needle gate

Source: specs/orvlet-engine-flint-context-row-2200.md § Tokenizer-sized needle gate

The previous character estimate requested 400K but actually prefilling 456,180 tokens; that
retrieval failure remains retained. The harness now sizes the same filler/needle depth through
the existing loaded model `/apply-template` utility before any long inference. A bounded binary
search finds the shortest line count meeting the target, at most 64 tokens above it. Counts must
be safe positive integers, and failure to bracket/converge stops before inference. The needle
depth and correctness assertion do not change. The final generation usage must independently
match the measured count and remain in the target interval. Tokenizer sizing itself is not a
passing retrieval test. No model, cache precision or production inference policy changes.

## Orvlet Engine: multi-checkpoint prefix cache for sliding-window Flint (row 2161) — Settings, governor and HTTP (p5-cache, 2026-10-31)

Source: specs/orvlet-engine-flint-prefix-checkpoints-row-2161.md § Settings, governor and HTTP (p5-cache, 2026-10-31)

- Each retained checkpoint takes a governor lease (`NativeFlintPrefixCheckpoints.reserve`, set at load); a refused
  reservation evicts the oldest checkpoint, and an eviction or clear releases the lease. Status reports `governedBytes`.
- `GET /v1/cache/stats` carries `flint_checkpoints`; `GET/POST /orvlet/cache/flint-checkpoints` reads and changes
  `enabled`, `maximum_checkpoints` (1-64), `memory_cap_bytes` (<=64 GiB) and `clear`. Control method `flintCheckpoints`
  does the same for Main; Settings → Model library shows the count, bytes, hits and a cap field.
- The prompt boundary no longer prefills a cold Flint prompt above the checkpoint interval on its fixed schedule: it
  uses the model's checkpointed prepare, so the HTTP path stores and resumes checkpoints.

## GGUF CPU and Metal device topology — Apply, status line and Restore previous

Source: specs/orvlet-engine-gguf-device-topology-v153-row-1275.md § Apply, status line and Restore previous

- Settings → Local models → Orvlet Engine shows, for a loaded GGUF, a placement line (default or
  "N of M layers on CPU", from the model preset or the topology file, Metal and host weight bytes, and a
  stale tuning) and a **Recommend layer map** button (Cancel while it runs). The results dialog lists
  each map's Metal/host bytes, median and per-run rates and whether its output matched.
- The sweep, Apply and Restore use the same owned hook as MTP depth tuning (`useEngineTuning`): one
  operation at a time, fenced by the Engine generation and the measured load (`loadedAt`), by the
  services in use and by a snapshot of the target preset taken before the sweep.
- Apply sends `ISettingService.applyOrvletEngineTopologyWinner` with `change: apply` (the
  recommended map and its binding). The canonical settings owner, through the same queue, file lock
  and stale-write predicate as the MTP winner, compares the target preset with the snapshot (a
  difference is `conflict`), refuses managed presets, keeps every other preset and field, and writes
  `cpuLayerRanges` and `topologyTuning` together (a preset with `gpuLayers` and a CPU map is refused).
  The map applies on the model's next load; the loaded model is not reloaded.
- After Apply the card offers **Restore previous**: `change: restore` with the preset captured before
  Apply (or none, which removes the preset Apply created), admitted only if the target is still the
  preset Apply wrote. Restore is a settings change only and  …

## Native Tencent Hy4-Flash Adapter

Source: specs/orvlet-engine-hy4-flash.md § Native Tencent Hy4-Flash Adapter

Status: Implemented (exact `hy_v4_flash.py` native Swift MLX architecture, HyperConnections, Gated MLA with CompressedIndexer, LatentMoE with ClampedSwiGLU and mixed affine + Q2_0 `PackedExperts` quantization, real SSD-offloaded `engram-iq4nl.gguf` + `engram-complete.json` container reader with bounded `pread`/mmap IQ4_NL decoding and LRU hot cache, DFly lossless speculative verification, and catalog metadata for `nace-ai/Hy4-flash-MLX-3.1bit` and `tencent/Hy4-flash`).

## Hybrid MoE artifacts and lookaside drafting — Production Node/UI handoff (row 2357 follow-through)

Source: specs/orvlet-engine-hybrid-moe-lookaside.md § Production Node/UI handoff (row 2357 follow-through)

The Local Host's existing private settingService owns `workspaceLookaside`, a bounded map keyed
by `workspaceIdentity?.trim() || workspacePath`. Each grant records its path, enabled state,
revocation epoch and explicitly approved non-secret text. Settings → Privacy exposes a local
workspace-only editor: text is not approved until the user confirms it contains no secrets and
presses Enable. Revoke rotates the epoch and disables ingestion/queries without deleting data.
There is no automatic conversation, tool-result or file ingestion and no new task-state owner.
The service assigns a fresh epoch to changed grants; the UI uses existing useSettings/platform
settings writes. Remote identities/sessions cannot read this machine's grants as local authority.

## Orvlet Engine: local image generation — Choosing the image model

Source: specs/orvlet-engine-images.md § Choosing the image model

- The image model is a **setting**, like the embedding encoder: Settings → Model library → Library
  → **Use for images** on an image row stores `orvletImageModel`; **Stop using for images** clears
  it. Main passes it to the engine as `options.imageModel` in `hello` and `configure`.
- An API request cannot choose or swap it. `model` may be omitted or must equal the chosen id (else
  404 naming the chosen one). Without a choice the answer is 400 "No image model is chosen. Choose
  one in Orvlet: Settings → Model library → Use for images." A chosen id that is not on this Mac is
  404; one that is not loadable is 400 with the reason.
- `/v1/models` lists the chosen model (when it is on this Mac and loadable) with
  `capabilities: ["images"]`, `family` and `loaded`.

## Orvlet Engine: local image generation — Memory

Source: specs/orvlet-engine-images.md § Memory

- The image model is admitted by the same `EngineGovernor`: while loading, its weights plus 512 MiB
  resident and its weights again as transient loading memory; during a generation, working memory of
  1 GiB plus 12 KiB (Stable Diffusion) or 8 KiB (FLUX) per output pixel. The Stable Diffusion figure
  is measured (below); the FLUX figure is an estimate.
- **An image request never evicts the chat model.** When the image model would fit only if the
  loaded chat model were unloaded, the request is refused with 503 `resource_pressure` and a message
  naming both sizes and the chat model, and saying how to unload it (Settings → Local models →
  Unload). When it can never fit the engine's budget the refusal is 400 ("Choose a smaller image
  model"). Critical memory pressure refuses as for chat.
- **A chat model load releases an idle image model** (loading is exclusive with generation, so the
  image model is never in use then). The next image request loads it again.
- The engine bounds MLX's buffer cache to 256 MiB when an image model loads (as for chat models) and
  clears it after every image; the VAE decoder is evaluated layer by layer so that full-resolution
  intermediates do not all stay alive.

## LAN sharing peer acceptance — Procedure

Source: specs/orvlet-engine-lan-sharing-peer-acceptance-20260930.md § Procedure

1. On the serving Mac, load the model to share. In Settings → Model library → Engine, turn on
   **Share on the local network**, select an address for its active LAN or Tailscale interface, and
   leave **Advertise with Bonjour** on when checking discovery. Keep the status card open.
2. On a physically separate Mac on that same LAN, use Settings → Model providers → **Add provider**
   → **Other local OpenAI-compatible server**. Set its base URL to the address shown by the serving
   Mac (including `/v1`) and save the LAN key as its API key. Choose **Fetch models**, select the
   shared chat model, then send a short prompt in a new task. This checks Orvlet's real provider
   request path. The built-in Orvlet Engine provider points to this Mac's own loopback listener and
   is not the remote connection.
3. As an independent protocol check, check out the same Orvlet revision on the second Mac and run:
   `node scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs`
4. Enter the base URL shown by the serving Mac (including `/v1`). For HTTPS, export the public
   certificate from the serving Mac and enter its PEM file path when asked. The client trusts that
   certificate for this run only; it does not disable certificate validation. For HTTP, the helper
   warns that the key and prompt cross the network in plain text and requires an explicit typed
   acknowledgement before asking for the key.
4. Enter the LAN key at the hidden prompt. The helper requests `GET /models`, offers the  …

## Orvlet Engine: LAN model sharing and port selection — What is shared

Source: specs/orvlet-engine-lan-sharing.md § What is shared

`/health` and Ollama `/api/embed` remain excluded from this allowlist and are known
Engine routes refused with 403 (see `engine-health-and-ollama-embeddings.md`).
