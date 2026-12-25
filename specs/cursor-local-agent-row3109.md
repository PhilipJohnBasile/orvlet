# Cursor local runtime agent (row 3109)

## Goal

Offer **Cursor** (`cursor`) as a selectable external coding agent using the user's own Cursor sign-in
(`cursor-agent login`) or an explicit user-supplied Cursor API key stored in Orvlet's OS-backed
credential store, driven through Cursor's local agent runtime (`cursor-agent acp` / `cursor agent acp`,
protocol `cursor-local`).

This specification covers the Row #3109 capabilities on top of `specs/external-agents.md`:

- **Models and parameters:** negotiated from the live Cursor local runtime session (standard ACP
  `configOptions`, legacy `models`/`modes`, and Cursor parameterized model specifications such as
  `claude-opus-4-8[context=1m,effort=high,fast=false]`).
- **Streaming, images, interrupt and queued messages:** streamed text, reasoning, tool calls/diffs,
  plans and context usage; image attachments gated by `promptCapabilities.image`; clean cancellation
  (`session/cancel` with bounded grace period and process-group teardown); queued follow-up messages
  admitted in order through Orvlet's `CommandInbox`.
- **Read-only MCP and plugin discovery from Cursor's config on disk:** inspects `~/.cursor/mcp.json`,
  `<workspace>/.cursor/mcp.json`, `~/.cursor/plugins/`, and `<workspace>/.cursor/plugins/` read-only,
  strictly redacting secret values in logs and UI and surfacing configured server/plugin names and
  status honestly.
- **Explicit Restart agent session:** a task-level v4 command (`restartExternalAgent`) available in the
  task menu and external-agent bar that cleanly terminates the child process group without leaking
  orphan processes, preserves the task transcript and saved options, queues a bounded redacted
  handoff for the next turn, and starts a fresh local runtime session.
- **Read-only task children:** provider-reported Cursor subagents/task tools appear as read-only
  child rows on the parent timeline (row 3103), and both read-only child permission requests and tasks
  bound with immutable `executionRole: "read-only"` fail closed on any mutating or command-execution
  tool.
- **Credential-store boundary and Sign out:** an optional user-supplied Cursor API key is kept strictly
  in Orvlet's Host OS-backed credential store under a Host-private key (`cursor-agent:api-key`), never
  written to `external-agents.json`, never readable by the renderer, and passed only to the `cursor`
  subprocess via `CURSOR_API_KEY`. Sign out forgets Orvlet's stored key cleanly without touching
  Cursor's own auth store; confirmed `cursor-agent logout` runs Cursor's own logout and also forgets
  any Orvlet-stored key.

## Why Orvlet drives `cursor-agent` rather than bundling `@cursor/sdk`

The npm package `@cursor/sdk` is distributed under a proprietary license (`SEE LICENSE IN LICENSE.md`)
and depends on `@statsig/js-client` (third-party telemetry/feature-flag client). Bundling it would
violate Orvlet's license allowlist (`scripts/licenses.mjs`) and telemetry prohibition (`AGENTS.md`).
Orvlet instead drives the user's own installed Cursor local runtime (`cursor-agent acp`, falling back
to `cursor agent acp`) over stdio JSON-RPC through the dedicated `cursor-local` protocol adapter.
Orvlet never installs, downloads, or signs into Cursor on the user's behalf.

## Ownership and boundaries

```text
input -> single owner -> command admission -> state transition -> contract/event
                  └── persistence / replay / projection are derived from the owner
```

- **Host credential store (`ICredentialService`):** sole owner of `cursor-agent:api-key`. The prefix
  `cursor-agent:` is rejected by `createRendererCredentialService`, so renderer code cannot read,
  overwrite, or delete it directly. Fails closed when OS-backed encryption is unavailable.
- **Host external-agent service (`IExternalAgentService`):** owns `saveCursorApiKey`,
  `clearCursorApiKey`, `inspectCursorConfig`, and write-only `cursorAuth: { hasStoredApiKey, authMode }`
  status on `ExternalAgentListItem`. Never returns or logs the secret value.
- **Agent runtime of the workspace (`AgentRuntime` + `ExternalAgentPort`):** sole owner of task
  sessions, `CommandInbox` admission, transcript persistence, `external_agent` binding persistence,
  and the `cursor-local` child process lifecycle.
- **Adapter (`apps/orvlet-cli/packages/adapters/src/external-agent/cursor-*`):** owns the child
  process group behind `@orvlet/shared/parent-death-watchdog`, JSON-RPC wire handling, Cursor option
  and parameterized-model negotiation, child-task extraction, and fail-closed read-only permission
  filtering. Never imports repositories, UI, or Host services.
- **Main:** owns no task or credential state for Cursor.

## Protocol (`cursor-local`)

- Built-in catalog entry `cursor` in `@orvlet/shared/external-agents`:
  - Candidate 1: `cursor-agent acp` (`protocol: "cursor-local"`)
  - Candidate 2: `cursor agent acp` (`protocol: "cursor-local"`)
  - Allowed pass-through environment variable: `CURSOR_API_KEY` (when set in the shell, overridden by
    a saved Host credential-store key for the `cursor` agent only).
  - Maintenance commands: `updateArgs: ["update"]`, `signOutArgs: ["logout"]`.
- Handshake: `initialize { protocolVersion: 2, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(elicitation ? { elicitation: { form: {}, url: {} } } : {}) }, clientInfo }` accepting protocol version `1` or `2`.
- Session lifecycle:
  - `session/new { cwd, mcpServers }` or `session/load { sessionId, cwd, mcpServers }` when resuming a
    saved native session and `agentCapabilities.loadSession === true`.
  - If `session/load` fails or is unsupported, falls back to `session/new`, emits `onResumeFallback`
    and an explicit timeline notice, and uses `freshStartPrompt` (bounded redacted handoff) so no
    context is silently lost.
  - Native session identity is persisted through `onSessionReady(binding)` before `session/prompt` is
    sent.
  - Explicit pre-prompt discovery (`discoverSessionOptions`) opens the local runtime session without
    sending a prompt so models and parameters can be chosen before the first message.

### Models and parameter negotiation (`cursor-options.ts`)

- Reads all advertised `configOptions` (select options for model, mode, reasoning/thinking/effort,
  fast mode, context window, or other advertised parameters) plus legacy `models` and `modes`.
- Supports Cursor's parameterized model syntax (`baseModel[key=value,...]`, e.g.
  `claude-opus-4-8[context=1m,effort=high,fast=false]`) and structured per-model parameter metadata
  (`parameters`, `supportedReasoningEfforts`, `thinkingLevels`, `supportsFastMode`, `contextSizes`)
  when reported by the runtime:
  - Exposes advertised parameters as dedicated `ExternalAgentOption` entries (`category: "thought_level"`
    for effort/reasoning/thinking, `"mode"` for mode, `"other"` for fast/context/additional
    parameters) without inventing options a model does not advertise.
  - Applying an option uses `session/set_config_option` for real config options, `session/set_mode`
    for legacy modes, and `session/set_model` (including formatted parameterized model IDs when the
    session exposes parameterized model variants) for model/parameter updates.
  - Rejects unadvertised values before sending them on the wire (except validated custom model IDs
    when `allowCustom: true`).
  - Live `config_option_update`, `current_mode_update`, and `available_commands_update` notifications
    keep options and slash commands synchronized between turns.

### Streaming, images, interrupt, and queued messages

- **Streaming:** maps `agent_message_chunk` → streamed text, `agent_thought_chunk` → streamed
  reasoning, `tool_call` / `tool_call_update` → tool rows and diffs, `plan` → `TodoWrite` plan rows,
  `usage_update` → context usage (never fabricated token counts), `session_notice` / `_meta.orvlet.notice`
  → attributed timeline notices.
- **Images:** sent as ACP `image` blocks only when `promptCapabilities.image === true`; otherwise
  rejected before transmission with `ExternalAgentError("unsupported_input", ...)`.
- **Interrupt:** aborting a turn sends `session/cancel { sessionId }`, aborts pending permission and
  elicitation prompts, waits up to 10 s for the prompt RPC to settle, and then stops the process
  group (`SIGTERM`, `SIGKILL` after grace). Aborting during `initialize`, `session/new`, or
  `session/load` stops the process immediately.
- **Queued messages:** follow-up messages submitted while a Cursor turn is active are admitted through
  the existing v4 `CommandInbox` in arrival order and drained sequentially once the active turn
  settles.

## Read-only Cursor MCP and plugin discovery on disk

Shared helper `discoverCursorDiskConfig` (`@orvlet/shared/cursor-local-node`):

- **Allowed paths only:**
  - User MCP config: `~/.cursor/mcp.json`
  - Project MCP config: `<workspace>/.cursor/mcp.json`
  - User plugins: `~/.cursor/plugins/` (entries with `plugin.json`, `.cursor-plugin/plugin.json`, or `mcp.json`)
  - Project plugins: `<workspace>/.cursor/plugins/`
- **Never read:** Cursor authentication/session stores (`cli-config.json`, `auth.json`, Keychain,
  SQLite state databases, token files).
- **Safety bounds:** asynchronous I/O only, 512 KiB per-file read cap, at most 128 MCP servers and
  128 plugins per inspection, and `realPathStaysInside` symlink containment on workspace paths (a
  workspace file or plugin directory that symlinks outside the workspace is skipped with a
  diagnostic).
- **Strict secret redaction:**
  - `env` and `headers` expose **key names only** (`envKeys`, `headerKeys`), never values.
  - URLs have userinfo (`user:pass@`), query strings, and fragments stripped before returning.
  - CLI command arguments are never returned raw; only the command executable label is exposed, and
    any secret values present in `env`, `headers`, URLs, or args flip `hasRedactedSecrets: true`
    without leaking the value into return objects, UI, or logs.
- **Honest status:** each server reports `status: "configured" | "disabled" | "invalid"` reflecting
  the on-disk configuration (never claiming a live connection Orvlet did not establish). Malformed
  JSON files produce a bounded diagnostic entry without crashing discovery or the runtime.
- **Surfacing:**
  - Host RPC `IExternalAgentService.inspectCursorConfig({ workspacePath })` powers an explicit
    **Inspect Cursor config** / **Refresh** view on the Cursor card in Settings → Coding agents (no
    background polling or startup reads).
  - The `cursor-local` driver runs the same read-only discovery at session start and reports bounded,
    secret-free diagnostics when disk configuration is malformed or lists configured Cursor MCP
    servers/plugins.

## Explicit Restart agent session (`restartExternalAgent`)

- **Protocol command:** v4 `restartExternalAgent` (`z.object({}).strict()`), admitted through the
  existing `CommandInbox`.
- **Preconditions:**
  - Refused for Orvlet built-in tasks ("This task is carried out by Orvlet; there is no external agent
    session to restart.").
  - Refused while a turn is running, a turn start reservation is active, foreground execution is
    active, or the runtime is shutting down ("Stop the running turn before restarting the agent
    session.").
- **Execution order (explicit time):**
  1. Runtime verifies single-owner idle state.
  2. `port.restartSession(cwd)`:
     - Terminates the live child process group (`SIGTERM`, then `SIGKILL` after grace) and awaits
       process exit so no orphan process survives.
     - Clears `acpSessionId` so the replacement session starts fresh instead of resuming a wedged
       session.
     - Preserves task settings (`agentId`, `title`, `useWorktree`, `worktree`, `cwd`,
       `selectedOptions`, `executionRole`) and the entire Orvlet conversation transcript.
     - When `cwd` already exists (workspace path or created worktree), starts a fresh local runtime
       session immediately, re-applies `selectedOptions`, and captures the new native `sessionId`.
  3. Runtime sets `externalAgentHandoffPending = this.sessionPersisted` and clears
     `externalAgentResumeCovered`, so the next user message delivers the bounded redacted handoff of
     the preserved transcript.
  4. Runtime increments `externalAgentBindingGeneration`, re-attaches option/command projection,
     persists the updated `external_agent` binding (`required: true` when persisted), publishes
     `ExternalAgentChanged` and `publishCurrentAi`, and appends a `ContextReloaded` timeline notice
     ("Restarted <Title> session. Conversation history was preserved.").
- **UI entry points:**
  - Task menu (`WorkspaceHeaderSections.tsx`): **Restart <Title> session** (`TaskAgentRestartMenuItem`).
  - External agent options bar (`ExternalAgentOptionsBar.tsx`): compact **Restart session** button
    (disabled while running or busy).

## Read-only task children

1. **Parent timeline read-only child list (row 3103):**
   - Cursor subagents, task tools (`Task`, `subagent`, `Subagent`, `explore`, `search_agent`,
     `codebase_search_agent`, `generalPurpose`, `delegate`), nested `parentToolCallId` /
     `childSessionId` updates, and batch launches are extracted by `cursor-subagent.ts` and rendered
     through `ExternalAgentTimeline` → `ExternalChildListCard` as read-only `Subagent` rows under the
     parent task. No synthetic Orvlet child session is created; messages go only to the parent.
2. **Read-only tool and permission boundary enforcement:**
   - Allowed read-only tool kinds are strictly `read`, `search`, `think`, and `fetch` (and tool titles
     must not denote mutating or shell operations).
   - **Per-child read-only requests:** if a `session/request_permission` arrives for a child sub-task
     marked read-only (`_meta.readOnly === true`, `_meta.subagent.readOnly === true`,
     `rawInput.readOnly === true`, or `rawInput.mode` in `["ask", "plan"]`), any non-read-only tool
     call (`edit`, `delete`, `move`, `execute`, `other`) is denied immediately at the adapter boundary
     with a clear timeline notice; it never reaches auto-approval or Full access.
   - **Read-only child tasks (`executionRole: "read-only"`):**
     - Tasks may be created with `externalAgent.executionRole = "read-only"` (additive alongside
       `"text-only"`). Only protocols enforcing read-only boundaries (`cursor-local`) accept it;
       other protocols refuse creation explicitly.
     - Persisted immutably on the `external_agent` binding; cannot switch agents, cannot import a
       pre-existing mutable native session, and cannot switch Cursor's session mode to a non-read-only
       mode via `setSessionOption`.
     - On session open, if Cursor advertises a read-only mode (`ask` or `plan`), the driver selects it
       automatically.
     - Enforces fail-closed denial of all non-read-only permission requests both in the `cursor-local`
       adapter and as defense-in-depth in `external-agent-permission.ts`.

## Credential-store boundary and Sign out

- **Storage:** `cursor-agent:api-key` in the Host's OS-backed `ICredentialService`.
  - `IExternalAgentService.saveCursorApiKey({ apiKey })` validates a non-empty key, requires OS-backed
    credential storage (fails closed if absent), stores the key, and returns the updated agent list
    with `cursorAuth: { hasStoredApiKey: true, authMode: "stored-api-key" }`.
  - `IExternalAgentService.clearCursorApiKey()` deletes `cursor-agent:api-key` from the Host
    credential store and returns the updated agent list with `cursorAuth: { hasStoredApiKey: false, authMode: "cursor-cli" }`. It never touches `~/.cursor/` or Cursor's own auth store.
  - `IExternalAgentService.signOutAgent({ id: "cursor", confirmedCommand })` runs the confirmed
    `cursor-agent logout` command AND deletes `cursor-agent:api-key` from Orvlet's credential store so
    signing out forgets stored credentials cleanly.
- **Process isolation:**
  - `agentSecretSpawnEnv` loads `cursor-agent:api-key` into `ORVLET_AGENT_SECRET_<hash("cursor\0CURSOR_API_KEY")>`
    at CLI runtime spawn.
  - `sanitizeOrvletRuntimeEnvInPlace` captures the value into private memory and removes the variable
    from the CLI runtime's `process.env`.
  - Only `external-agent-binding.ts` launching the built-in `cursor` agent reads
    `getCapturedAgentSecret("cursor", "CURSOR_API_KEY")` and passes `CURSOR_API_KEY` in the child
    process environment (never in argv, never to other agents, Bash tools, or MCP servers).
  - Host-side `agentSessionOps` (`startAgentSignIn`, `listAgentSessions`) injects the stored key only
    for `cursor`.
  - A saved or cleared API key takes effect for newly spawned workspace runtimes (or on the next
    Host sign-in / session list call).

## Verification

- **Deterministic unit/adapter/core/service/UI tests (scripted stand-ins, no account required):**
  - Shared pure & node tests: parameterized model parsing/formatting, URL sanitization, read-only
    tool classification, `~/.cursor/mcp.json` + `.cursor/mcp.json` + plugins discovery with symlink
    escape blocking and secret redaction.
  - Adapter tests (`external-agent-cursor-local.row3109.test.ts`): `cursor-local` driver over real
    stdio with a scripted stand-in covering model & parameter negotiation (configOptions + bracket
    parameter overrides), streaming text/reasoning/tools/plan/usage, image attachments (supported and
    unsupported), interrupt (`session/cancel` + process teardown), Restart agent session (old PID
    killed, no orphans, fresh session ID, preserved options), provider-reported read-only task
    children, read-only child permission blocking, and `executionRole: "read-only"` enforcement.
  - Bootstrap/runtime tests (`external-agent-cursor-runtime.row3109.test.ts`): queued messages via
    `CommandInbox`, `restartExternalAgent` v4 command preserving transcript and handing off bounded
    redacted history, isolated `CURSOR_API_KEY` delivery (reaches `cursor` only, absent from runtime
    env and other agents), `executionRole: "read-only"` immutability.
  - Service tests (`cursorLocalAgent.row3109.test.ts`): credential-store save/clear/fail-closed,
    renderer RPC rejection for `cursor-agent:api-key`, `signOutAgent` forgetting stored key without
    touching fake `~/.cursor` auth files, `inspectCursorConfig` read-only redaction.
  - UI tests (`cursorLocalSettingsAndRestart.row3109.test.tsx`): `CursorLocalPanel` API key
    save/sign-out & MCP/plugin inspection rendering (no secrets displayed), `TaskAgentRestartMenuItem`
    and `ExternalAgentOptionsBar` Restart session action routing.
- **Read-only local binary check (when `cursor-agent` is installed):**
  - `cursor-agent --version`, `cursor-agent --help`, and isolated empty-HOME `cursor-agent acp`
    `initialize` handshake (no user credentials accessed, zero prompts sent).
- **Unrun live gates (reported separately):**
  - Live signed-in Cursor model turns, live Cursor API key billing/authentication against
    `api2.cursor.sh`, and packaged Electron end-to-end verification remain separate owner-approved
    gates.

## Edit from here rewind (WS-2F)

When the user edits an earlier prompt or rewinds a Cursor task (`editUserQuery` / `/rewind` ->
`rollbackExternalAgentAfterRewind`), Orvlet forwards a structured rewind target
(`{ keptMessageCount, targetMessageId, checkpointId }`) to `CursorLocalSession.rewindSession`
(`apps/orvlet-cli/packages/adapters/src/external-agent/cursor-rewind.ts`).

- **Checkpoint and turn tracking:** `CursorTurnCheckpointTracker` records turn boundaries and any
  native `runId` / `checkpointId` reported on `session/prompt` responses or `session/update`
  checkpoint frames (`checkpoint`, `run_checkpoint`, `_meta.checkpointId`).
- **Native rewind when supported:** When the live Cursor runtime advertises rewind/rollback
  capability (`sessionCapabilities.rewind` or `sessionCapabilities.rollback`) or accepts
  `session/rewind`, the driver sends `session/rewind { sessionId, checkpointId?, afterRunId?,
  messageIndex? }`, truncates its local turn tracker to the kept point, and retains the active
  session ID (`native: true`).
- **Structured unsupported fallback:** When the installed Cursor CLI version does not advertise or
  implement `session/rewind` (JSON-RPC `-32601` Method not found or absent capability), the driver
  returns a structured non-native outcome (`native: false`, `reasonCode: "rewind_unsupported"`),
  cleanly closes the stale session process, clears `acpSessionId`, and lets Orvlet's next turn hand
  off the truncated kept transcript honestly. If an explicit `checkpointId` does not match any known
  checkpoint, it returns `reasonCode: "checkpoint_not_found"` without corrupting session state.
- **Invariants:** Rewind is refused while a turn is running (`reasonCode: "turn_active"` / protocol
  error). Orvlet never inspects or mutates Cursor's private SQLite/blob auth or checkpoint files on
  disk.
- **Verification:** `apps/orvlet-cli/packages/adapters/test/external-agent-cursor-local.row3109.test.ts`
  and `apps/orvlet-cli/packages/adapters/test/external-agent-depth.ws2f.test.ts`.
