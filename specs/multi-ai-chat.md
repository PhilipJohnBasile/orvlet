# Multi-AI Chat (epic)

## Goal

One conversation can use any AI, and several at once, with everything Orvlet already has. The user
picks an AI per turn and keeps the conversation when they switch. Any AI in the conversation can hand
work to any other AI and see the result. Local models, cloud models and installed coding agents are
equals in this: an Engine model, an Apple Foundation Model, a configured cloud provider and an ACP
agent such as Claude Code or Codex all appear in the same picker, the same timeline and the same
delegation tools.

The owner asked for this on 2026-11-05 after using T3 Code (MIT). This is a clean-room build of the
behavior. T3's orchestration documents (`docs/orchestration-v2/` at 935818e422) are a design reference
only: copy no code or prose. Local-first rules still hold: no hosted service, no account Orvlet invents,
no telemetry.

## Principles

1. **The conversation is Orvlet's.** Orvlet owns the task and its message history. An AI is attached
   for a run. A provider's session id is a reference kept beside the run, never the identity of the
   task. Workspace identity stays `workspaceIdentity?.trim() || workspacePath`.
2. **Capabilities, not names.** What an AI can do comes from one capability description. The interface
   and the runtime read that description and never branch on a provider's name. A missing capability is
   shown and handled by a stated policy, not guessed.
3. **A switch is a visible event.** Changing AI creates a handoff record that says what was transferred.
   It is not a hidden prompt.
4. **A handoff is a budgeted selection, not an agent's summary.** Messages keep their full text, order
   and role. The user's new request is never shortened. Omitted history stays reachable through a read
   tool. It carries no reasoning, tool state or attachments from the previous AI.
5. **Going back resumes.** Returning to an AI used earlier resumes that AI's own session where it can,
   with only what happened since. If that fails, it starts fresh with a bounded selection.
6. **Children never close the parent.** A delegated AI runs as its own visible task. Only the root run
   finishes a user turn. A finished child wakes its parent.
7. **Data boundaries are visible.** Sending a conversation to a different provider is an egress event.
   The user sees which provider receives it, and every existing rule applies to the handoff: private
   composer messages stay out, secrets are not sent, Work offline and the restricted profile are obeyed.
8. **Tool approvals stay.** Each AI runs under the task's permission rules. Delegation grants nothing
   a parent does not hold.

## Design

Traced against the code on 2026-11-05. Most of the conversation is already Orvlet's: an external turn is
an ordinary Orvlet session whose rows and messages live in the session store (`specs/external-agents.md`).
Four things are missing, and the foundations add exactly those.

| Today | Gap | Foundation |
| --- | --- | --- |
| One `external_agent` entry per task, rewritten on a switch | The earlier agent's session id is lost | Run records and session references |
| Assistant messages of an external turn are stamped with Orvlet's selected model | A reply looks like it came from another AI | Attribution stamped at the edge |
| `Boolean(config.externalAgent)` decides what the interface and runtime offer | Behavior depends on who, not on what it can do | One capability description |
| A turn does not say who answered it | No per-turn attribution | `turnHeader.ai` |

### State owners

The task's runtime is the single writer of everything below, as it already is for the binding. Main and
the Local Host own none of it. The interface reads the projection and sends commands.

| State | Owner | Stored in |
| --- | --- | --- |
| Conversation | Runtime | Session store messages (unchanged) |
| Who answered a turn | Runtime, written once when the turn starts | `TurnStarted.ai`, the user message's `metadata.ai`, external assistant messages' `metadata.ai` |
| Run lifecycle | Runtime | `ai_run` session entry, one per turn |
| A provider's session reference | Runtime | `ai_session` session entry, one per AI |
| Current binding | Runtime | `external_agent` entry (unchanged, so an older Orvlet still opens the task) |
| Current AI and capabilities | Runtime, projected | `AiChanged` event, `config.ai` in the snapshot |

The attribution in `ai_run` and on messages is the same immutable value, written once. Messages carry it
because forks and rewinds copy messages and not entries, and because cold hydration reads messages.

### Data model

`@orvlet/shared/ai-participants` holds the schemas, so the protocol, contracts, runtime and interface
share one definition.

- **AiAttribution** `{ runner, id, integration, title, providerId?, modelId?, location }`. `runner` is
  `orvlet` or `external`, the two ways a turn is carried out. `id` is the instance (below) and `integration`
  is what it configures. `location`
  is `local` (the model's endpoint is on this Mac or the local network), `cloud`, or `agent` (an external
  agent chooses its own model and endpoint, and Orvlet does not know them) or `unknown` (no model is
  resolved yet). A model id that is a local file path is dropped, as in the task archive.
- **AiRunRecord** (entry type `ai_run`, id `<task>:ai_run:<turnId>`, `touchSession: false`):
  `{ version: 1, runId, turnNumber, userMessageId, ai, options?: { mode?, reasoningLevel? },
  session?: { kind, id }, modelsUsed?, workspaceKey, remoteSessionId?, cwd, status, startedAt, endedAt?, usage? }`.
  `runId` is the turn id. `status` is `running`, `completed`, `failed` or `cancelled`. `workspaceKey` is
  `workspaceIdentity?.trim() || workspacePath`; `remoteSessionId` is the remote Host route when there is one,
  so a restart reconnects through the same route and a local path is never merged with a remote identity
  that happens to share it. Only the two task-turn entry points open a run: compaction,
  reload, rewind, decisions and notices do not. Ephemeral tasks record nothing.
- **AiSessionRef** (entry type `ai_session`, id `<task>:ai_session:<aiId>`): `{ version: 1, aiId, integration, title,
  kind: "acp" | "agui" | "native", nativeId, cwd?, worktree?, lastRunId?, coveredThroughMessageId?, updatedAt }`.
  `coveredThroughMessageId` is the last message this AI saw, which story 3227 uses to send only what
  changed. A provider's id is never a task identity and is never read as one.

A run that is still `running` when a task is opened was cut off: `readAiRuns` reports it as `interrupted`
without rewriting the record.

### Migration

None runs, and no user action is needed. Records are read through two functions:

- `readAiSessionRefs` folds the legacy `external_agent` entry in as a reference when it has a native id and
  no `ai_session` entry exists for that agent. This also covers entries with `active: false`.
- A turn from before attribution has no `metadata.ai` and shows what it showed before. Its stored model
  fields cannot settle who answered: external turns were stamped with Orvlet's selected model. Old
  messages are not rewritten and nothing is guessed.

### Capability description

`AiCapabilities` (version 1) has the sections the row names, and each value is a fact a consumer can act on.
It must fit every provider the owner asked for: Codex, Claude, Cursor, Grok, OpenCode, Pi, Antigravity, Kiro,
Muse, fx and ACP Registry agents. So it covers what those differ on, and a capability left on that fails at
runtime is a bug.

| Section | Fields |
| --- | --- |
| `session` | `resume`, `fork`, `modelSwitch`, `modeSwitch`, `permissionModes` (only modes the AI enforces itself), `options` (`fixed`, or `advertised` by the live session) |
| `turn` | `interrupt`, `steer`, `images`, `usageLimits` |
| `streaming` | `text`, `reasoning`, `toolProgress` |
| `tools` | `calling` (`native`, `text`, `off`, `agent`), `orvletTools`, `orvletMcp`, `acceptsMcpServer` |
| `approvals` | `kind`: `orvlet` (Orvlet's permission engine decides), `relayed` (the AI asks and Orvlet answers), `none`; `nativeOptions` (the AI's option ids go back unchanged) |
| `planning` | `structuredPlan`, `planMode` (only when its plan output becomes a plan card), `questions` |
| `subagents` | `orvletChildren`, `reportsOwnChildren`, `backgroundWork` (it starts work that can finish after a turn settled) |
| `contextTransfer` | `input` (`history`, `prompt`), `compaction` (`orvlet`, `agent`, `none`), `maxHandoffChars` |
| `checkpoints` | `files`, `conversationRewind` |
| `contextWindow` | `tokens` (a number, or null when unknown), `source` (`model`, `agent`, `unknown`) |

`source` at the top level says how far to trust the description: `reported` once the AI has told Orvlet
(the ACP `initialize` answer, a resolved model), `assumed` before that.

Builders take facts and never a name:

- `orvletModelCapabilities(model)` for any model the built-in agent runs: cloud, Orvlet Engine, Apple
  Foundation Models. Tool calling, images and the context window come from the resolved model's properties.
- `externalAgentCapabilities(source, facts)` for everything outside the model loop. Every flag starts off,
  so a native driver declares only what its agent does.
- `acpAgentCapabilities(facts?, flavor?)` for ACP agents, from `initialize` (`loadSession`, image prompts).
  ACP Registry entries take no flavor; a small driver such as Grok adds only what the spec does not cover.
- `aguiAgentCapabilities()` for AG-UI endpoints.

A driver implements `ExternalAgentPort`, whose `capabilities()` and `binding()` are all the orchestration
sees. A native session id is stored with kind `native`. Agent-id checks never go in the generic ACP adapter.

`ExternalAgentPort.capabilities()` returns the port's current description. The runtime's
`currentAi()` is the one place that picks the builder; everything else asks it. It emits `AiChanged` when
the description or the AI differs from the last one emitted: at each task turn, after a switch, and when
an agent's `initialize` answer arrives.

`resolveSessionAi(config)` is the interface's single entry point. It reads `config.ai`, and for a snapshot
from an older Host falls back on `config.externalAgent` with `source: "assumed"`. When an opened task runs
the built-in agent and `config.ai` is still `assumed`, the pane enriches the description from the selected
model's registry facts (`orvletModelCapabilities`) until the runtime's `AiChanged` event arrives. Every
available entry in the unified AI picker — local Engine models, Apple Foundation Models, cloud models and
external harnesses — formats its capability summary (`model-option-capabilities`) through one shared pure
reader (`aiCapabilitySummary(capabilities)`), and every opened task with a reported AI description renders
the header AI chip (`v4-pane-ai-chip`, plus `v4-pane-external-agent` when an external agent is bound) whose
tooltip lists both its capability summary and its `aiLimits(capabilities)` degradation policies. It is the
only interface code allowed to look at `config.externalAgent` to decide behavior. A guard test rejects
comparisons against provider or agent names in the composer, timeline and runtime turn code
(`packages/ui/test/aiCapabilityNameBranch.row3224.test.ts`); template-owned features such as saved Engine
task presets pass a boolean capability flag resolved from the provider template rule outside the composer.

The composer's task-options rows follow that description too. A bound task shows the server-task row when
`session.options` is `advertised` — its models and options come from the live session through the
task-options protocol — and the generic agent-options row otherwise; only the existing-server integration's
description says `advertised`, so every built-in model, ACP and AG-UI description selects the generic row
whatever the agent is. A draft has no description yet, so its catalog entry decides: an entry carrying an
`openCodeServer` status belongs to that integration, and the server-task row appears once the status reports
a configured server. A session described as plain ACP is treated as plain ACP even when it runs an agent that
can also connect to a server; the port carrying the task decides the description, not the agent's name.

### Instances

An integration says what a program is; an instance is one configuration of it, with its own account,
environment, models and session state. Everything routes by instance, from the first commit:

- The instance id is the `agentId` the catalog, binding, kept-agent key, `ai_session` entry, run record and
  `AiAttribution.id` already use. A built-in or custom entry is the default instance of itself, so no stored
  task changes. Two instances therefore never share a connection, keeper, session reference or capability.
- A named instance is a custom entry in `external-agents.json`: `{ id, title, instanceOf, environment }`. It
  takes its integration's program and has no command of its own. `environment` holds values such as a config
  folder, and a `~/` prefix is the user's home.
- An instance must choose its own account. An integration declares the variables that do this in
  `accountEnv` (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`); with none declared, `HOME` or `XDG_CONFIG_HOME` is
  required. An entry that sets none, or repeats another instance's account, is skipped and Settings shows why.
- The agent's environment is already an allow-list, so ambient credentials do not reach an instance.
  Account variables its integration names are removed from what it inherits. Credentials are never stored:
  a variable whose name looks like one is refused in `environment` and is passed by name through `env`.
- An empty account value (`CLAUDE_CONFIG_DIR: ""`) means the integration's default folder: the variable is
  left unset, so the tool uses its own default. It counts as the default account, so an instance cannot repeat
  it. The custom setting changes only that variable: `HOME`, the system keychain and the other environment are
  not touched, and a folder written with or without a trailing slash is one account.
- Each instance has a thread home: its account folder, or the integration's default (`~/.claude`, `~/.codex`).
  An existing task moves between instances of one integration only when their thread homes are equal; the
  runtime refuses otherwise and the agent switch menu offers only compatible instances. Another integration is
  an ordinary handoff. A task saved before thread homes were recorded is not refused.
- Shared and shadow homes (Codex, row 3067): an instance with `sharedHome` keeps its threads, config and history
  in that shared folder, and its own `environment.CODEX_HOME` is a shadow home that holds only that account's
  `auth.json`. Before the tool starts, Orvlet links every entry of the shared home into the shadow home except
  `auth.json` and `auth.lock` (symbolic links, never copies, never overwriting a real file), creates the shared
  `sessions` folders if missing, and starts the tool with `-c cli_auth_credentials_store="file"` so the login is
  the file in the shadow home. A shadow home equal to the shared home is refused. A separate `CODEX_HOME` with no
  `sharedHome` keeps its sessions isolated and is not offered for a task of another home.
- Two instances of one integration signed in to the same account (Codex `auth.json`, Claude `.claude.json`)
  are reported in the catalog as `accountConflict`; only a non-reversible tag of the account is compared.
- The account home also decides the account and any billing project or subscription the tool itself reports:
  Orvlet stores no separate billing setting and passes no billing variable, so an instance cannot silently
  use another instance's billing project. For the built-in agent the provider entry already owns its keys,
  catalog and `AiAttribution.providerId`, which is the same rule at the provider level.
- A named Claude or Codex instance has one account selector in `environment`. A second selector
  in `envValues` or `sensitiveEnv`, or an attempt to replace `HOME`, causes that entry to be
  skipped with a Settings warning. Account folders must resolve to absolute paths without parent
  traversal. A managed environment that would redirect the selected account
  blocks launch. Ordinary per-instance settings and administrator restrictions still apply.
- Before admitting a shared Codex instance, the catalog checks the physical folders without
  creating them. Shared and shadow folders must be absolute after home expansion, disjoint even
  through aliases, and have separate login files. Linked login files or directories that cannot
  be verified make only that entry unavailable. Launch checks again before linking. Failure leaves
  the existing login files intact and never selects another account.
- A saved thread home remains authoritative for the lifetime of its binding, including reselecting
  the same id, restoring a task and resolving the next launch. A change to that id's integration or
  thread home blocks continuation before replacing or starting an agent. Restore the original setting
  to resume. No migration is needed. Older tasks without recorded homes, compatible shared-home
  switches and explicit handoffs to another integration keep their previous behavior.
- For the separate **Sign out…** command in Settings, confirmation for a named instance includes
  its selected account folder. The catalog and the service use the same read-only resolver. The
  service resolves the current entry again before running the exact confirmed command without a shell.
  A named Claude or Codex instance requires its native executable, an unambiguous, non-default
  config folder and a recognizable local account in its own regular file. Codex signs out using
  that folder's file store, including when its threads live in a different shared folder. An absent,
  aliased or ambiguous login, a disabled entry, or a stale confirmation cannot trigger a fallback to
  the default account. An adapter without a verifiable native command can still use its advertised
  ACP logout. This changes no saved settings, account files or task history during inspection.
- The named sign-out desktop check uses a disposable home and recording executables.
  Cancel must invoke neither tool. Verify the displayed path before confirmation, the
  resulting account environment, and refusal if a login becomes a link while the
  confirmation is open. On-disk test accounts must remain unchanged by the recorder.
- Reading the catalog is a `PATH` lookup and a file read. It starts nothing, creates no folder and signs
  nobody in, so a health check cannot change setup.
- For the built-in agent, a configured model provider is already an instance: the provider id is in
  `AiAttribution.providerId`, and its keys and catalog belong to it.

### Degradation policy

`aiLimits(capabilities)` returns the stated policy for each missing capability as `{ capability, text }`,
and the AI chip's tooltip lists them. These are the rules:

| Missing | Policy |
| --- | --- |
| `session.resume` | Returning starts a new session with a bounded selection of the conversation |
| `session.fork` | A fork starts a new session with a bounded selection |
| `session.modelSwitch` | The model picker is hidden; the AI chooses its own model |
| `session.modeSwitch` | The permission-mode switch is hidden; the AI's own rules apply |
| `turn.interrupt` | Stop ends the AI's process |
| `turn.steer` | Input sent during a turn waits in the queue |
| `turn.images` | An image is refused before sending, with the reason |
| `streaming.reasoning` | No reasoning trace; the AI answers directly |
| `tools.calling` is `off` | The AI answers in text only and cannot change anything |
| `tools.orvletMcp` | Orvlet's connectors are not offered to this AI |
| `approvals.kind` is `none` | The AI runs under its own rules; no approval panel appears |
| `planning.structuredPlan` | No plan panel; plans appear as ordinary text |
| `subagents.orvletChildren` | Delegation goes through Orvlet's tools once story 3100 lands; until then this AI cannot start Orvlet child tasks |
| `contextTransfer.compaction` is `none` | The conversation is not compacted; older messages leave the handoff first |
| `checkpoints.conversationRewind` | A rewind restores Orvlet's timeline and files; the AI's own session does not rewind, so it gets a fresh selection |
| `contextWindow.tokens` unknown | The context meter is hidden; handoffs use the default budget |

### Timeline

- `TurnStarted.ai` and `turnHeader.ai` carry the attribution; the row field is optional, so older snapshots
  still parse. Hydration reads the same value from the user message.
- The assistant message row of a turn shows the AI's title and model beside its actions.
- An external turn's assistant messages are written with `metadata.ai` and no `modelId` or `providerId`.
  ACP and AG-UI updates are mapped by the existing timeline code and are not given another provider's
  identity.
- A child's completion is an event of the child task or a row in the parent. It never ends the parent's
  turn, and a test holds this for sub-agent events during a running turn.

### Handoff selection (row 3178, built)

`selectAiHandoff` (`apps/orvlet-cli/packages/core/src/runtime/methods/ai-handoff-selection.ts`) replaces the
fixed "newest messages that fit" hand-over. It is pure and works on whole messages:

1. The task's active branch (rewind and branch cut honored), without synthetic, model-only or summary rows.
2. **The original request is pinned** (the first user message), when it fits whole.
3. **The newest whole messages that still fit** fill the rest of the budget, in chronological order. A message
   is never cut; one longer than the budget is left out whole and counted.
4. **Command outcomes** (one line per finished shell command: `[command exit 1] pnpm build`, or `failed: <reason>`,
   at most 8 per message) and **the partial work of a failed turn** (its text plus the note that the turn did not
   finish) ride with the message they belong to. Reasoning, tool output, file contents and attachments are not carried.
5. **The user's new message is not part of the budget** and is sent whole by the caller. When the target AI's
   context window is known, the budget is at most half of it (3 characters per token) minus the new message; if
   less than 1,000 characters would remain, the new AI **starts fresh** (`strategy: "none"`, reason
   `window-too-small`).
6. The result carries `record`: strategy, included message ids, omitted count, budget, what was excluded in
   words, command outcomes and failed turns carried. It is saved as an `ai_handoff` session entry
   (`aiHandoffEntrySchema`, `{ id, toAi, strategy, includedMessageIds, omittedCount, budgetChars, excluded,
   egress: { location, title }, … }`) before the first prompt to the new AI. Privacy filter placeholders and secret
   redaction are applied to the text exactly as before.

The cap is `contextTransfer.maxHandoffChars` of the AI (default 12,000 characters for an external agent), or the
runtime's `aiHandoffMaxChars()`; `clampAiHandoffChars` keeps it between 2,000 and 200,000 and falls back to the
default for anything that is not a number. Verification: `apps/orvlet-cli/packages/core/test/
ai-handoff-selection.row3178.test.ts` and the existing `external-agent-handoff.test.ts`.

**Timeline marker (built).** The first turn after a switch carries `AiAttribution.handoff`
(`aiHandoffNoticeSchema`: strategy, carried, omitted, budgetChars, commandOutcomes, failedTurns, reason). It is stamped
on the turn's `TurnStarted` event and on the stored user message, so a reload shows it too. The turn's AI label
(`TurnAiLabel`, `data-testid="v4-turn-ai-handoff"`) prints one sentence from `aiHandoffNoticeText`: "Carried 2 earlier
messages; 4 older messages left out (the AI can read them with the read_transcript tool)." or "Started fresh: ...".

**Setting (built).** Settings > Agent behavior > "Switch handoff size (characters)" stores `contextHandoffMaxChars`
(2,000 to 200,000, default 12,000; empty restores the default). It is synced like the attached-file budget
(`workspace/updateCompactionPreferences`, session startup preferences, live sessions via
`setContextHandoffMaxChars`) and reaches `selectAiHandoff` as `runtime.config.compact.handoffMaxChars`.

**Reading the rest (built, scoped).** When a handoff leaves messages out and the receiving agent is an ACP agent that is
not running yet, `offerHandoffTranscript` writes the left-out messages (whole, in order, after the same privacy filter and
secret redaction as the handoff) to a private snapshot file (`0600`, in a `0700` temporary folder removed when the agent is
closed or the snapshot replaced) and adds one server to that agent's `session/new`: `orvlet-task-history`, started as
`orvlet mcp serve --tools read_transcript --transcript-file <snapshot>`. It offers the single read-only tool
`read_transcript`, answers only for the task the handoff names (any other `task_id` is refused), makes no bridge call and
reaches no other task, no other Orvlet MCP tool and nothing outside the snapshot. This is the one exception to "Orvlet never
hands its own MCP servers to an external agent": the agent's per-agent tool switch (row 3100) and the other Orvlet servers stay
as they were. The tool is local file reading, so Work offline and the restricted profile (which allows a task to read its own
history) do not change it, and it grants nothing a permission rule governs. The handoff hint ("Read the rest with your
read_transcript tool (task_id …)") and the timeline's "the AI can read them with its read_transcript tool" are worded only
when the offer was made (`AiHandoffRecord.readTool`); otherwise the note says "Ask the user if you need them." An agent that
is already running, a native CLI and an AG-UI endpoint are not offered the tool.

Verification: `tests/fixtures/ai-handoff-real-app.row3178.mjs` (real Electron: four long messages with a 2,000
character cap, switch to a synthetic ACP agent, prompt content, `session/new` carries only the scoped server, the agent
calls `read_transcript` and receives an omitted message, timeline sentence, Settings control).

### Handoff record, tool surface (designs for later stories)

Stories 3178 and 3227 add an `ai_handoff` entry `{ version: 1, id, fromAi, toAi, targetRunId, strategy:
"selection" | "delta" | "none", includedMessageIds, omittedCount, budgetChars, excluded: string[],
egress: { location, title }, createdAt }` and a timeline marker. The budget comes from
`contextTransfer.maxHandoffChars`. The builder replaces `formatExternalAgentHandoff` and keeps its
protections, and a `ReadConversation` tool serves omitted history.

Stories 3176, 3206 and 3100 share one tool surface in core. It has the verbs wait, interrupt, search,
organize, transfer, queue, delegate and status. The in-app agent gets them as tools and external agents
get them through the stdio MCP server that `orvlet mcp serve` already provides, scoped to the calling task
and its permission rules. A delegate call creates a child task with `parentSessionId` and an
`AiAttribution` target. Children wake the parent through the existing background-wake path.

**Budget stop notice (row 3231, built).** Reaching the task budget is visible without expanding anything: before it throws, the
gate (`assertTaskAiBudgetAllowsNewWork`) records a `TaskBudgetStopped` event (`kind`, `used`, `limit`, what was blocked: a
built-in turn, an external-agent turn or a subagent). The projection turns it into a turn-tail notice row
(`timelineMarker` `taskBudgetStopped`), shown as "Stopped: token budget reached (15 of 1)" (cost in dollars, time in seconds)
with an "Open budget" action that opens the task's cost view where the budget is edited (`task-budget-stopped-notice`,
`task-budget-open`). The failed turn error or the refused Agent call still carries the full sentence in its own detail.

### Usage and budget across AIs (row 3231)

`packages/shared/src/ai-usage.ts` folds run records into one line per AI and a task total (tokens, time, known
cost). A run with no `usage` is counted as unknown: its AI line shows `unknown` or `partial` and its tokens stay
`undefined`, never zero. `evaluateAiBudget` applies one task budget (tokens, cost, time) across every AI and
child; reaching a limit returns a reason that the UI shows when it stops new work. When part of the usage is
unknown a token or cost limit is reported `unverifiable`, not satisfied. The task usage query and runtime
budget admission both consume this shared projection; neither owns another usage ledger.

For the original row3222 scenario, built-in turns with a recorded provider and model appear as separate
provider/model lines, even though their runtime AI id remains `orvlet`. External lines remain keyed by
instance id. Keys use the exact recorded pair, never display names or a model name alone. Legacy turns
without a complete pair retain the generic Orvlet line; no provider is inferred. Cost is assigned only
from the usage store's matching pair. Unattributed legacy cost is shown on the generic line only when
there are no identified built-in pairs, avoiding duplicate attribution. The task total still includes every known usage-store cost, including
requests with no matching run identity, so attribution cannot weaken budget enforcement. This is a read projection:
no stored run, provider session reference, permission, or command admission changes.

### Egress and suggestions (rows 3230, 3233)

`ai-egress.ts`: `evaluateAiEgress` returns, for a change from one AI to another, the notice the user sees (receiving
provider, whether it stays on this Mac, goes to a cloud provider or to an external agent) or a refusal under Work
offline or the restricted profile (a local target is always allowed). `aiEgressLogRecord` is the connection-log record:
counts only, never message text. `ai-suggestion.ts`: `suggestAi` ranks every AI, external agents included, from past
outcomes on this Mac (success rate, latency, known cost, local memory fit), skips unavailable AIs, needs a minimum
sample count, states its reason, has `switchesAutomatically: false` and returns `off` when the user disables it.
**Egress (row 3230, built).** `switchExternalAgent` refuses a switch to a different AI under Work offline or the restricted
profile (`refuseAiEgressIfNotAllowed`, `ai-egress-gate.ts`) before anything is bound, and records the refusal. After a
successful switch the app's confirmation names the receiving provider and where it runs (`switchedMessage`, from
`evaluateAiEgress`) before the next message sends anything. When the first prompt carries a handoff,
`recordAiHandoffTransfer` re-checks the policy, writes one record to the outbound connection log
(`network-audit.jsonl`, the entry's optional `handoff` object: from, to, location, included/private-excluded/redacted
counts, host = the receiver's title; never message text; always written, allowed or refused, never collapsed) and stamps
the receiver sentence on the handoff marker (`AiHandoffNotice.egress`, `v4-turn-ai-egress`). Settings > Privacy & network
lists the record ("Conversation to Fake Agent (external agent): 3 messages, 1 private left out, 2 secrets redacted").
Restricted profile rule: an external agent counts as leaving this Mac, so a switch to it is refused while the profile is on.
**Delegation (row 3230).** `app_delegate_task` (a task on another machine) is refused before any prompt under Work offline
(`workOfflineDelegationRefusal`, next to the restricted-profile refusal in `restricted-profile-permission.ts`) and under the
restricted profile (cross-task tools are off); with both off it still asks every time, in every mode. A child never has more
than its parent: `resolveSubagentPermissionMode` caps the requested mode at the parent's rank
(`capSubagentPermissionMode`: plan and reserved auto 0, Ask 1, Accept edits 2, Full access 3), the child's tool list is
bounded by the parent's allowlist and disallow rules and by the tools the parent actually has (an explicit `tools` list in a helper
profile drops any plain tool name the parent lacks, `resolveSubagentToolAllowlist`; the child's `RespondToCoordinator` reply channel is the one
exception), and its tool calls go through the same permission flow, so an
approval-required tool still asks. The child's effective mode rides on `subagent_spawned` (`permissionMode`) into the
subagent row and the Agent tool line prints "Runs with Ask before changes, never more than this task."
(`v4-subagent-effective-profile`).
Verification: `apps/orvlet-cli/packages/core/test/subagent-permission-mode.test.ts`,
`work-offline-delegation.row3230.test.ts`, `packages/shared/test/aiHandoffEgressLog.row3230.test.ts`, `tests/fixtures/ai-egress-real-app.row3230.mjs`
(real Electron: refusal under Work offline with the control succeeding once it is off). The same run proves the delegation refusals and the child's approval and effective profile.

**Suggestions (row 3233).** `ai-suggestion.ts`: `suggestAi` ranks every AI, external agents included, from past
outcomes on this Mac (success rate, latency, known cost, local memory fit), skips unavailable AIs, needs a minimum
sample count, states its reason, has `switchesAutomatically: false` and returns `off` when the user disables it.
**What it learns from (built).** Every finished run appends one record to `ai-run-outcomes.jsonl` next to the settings file
(`ai-outcome-history.ts`, `appendAiOutcome` in `ai-runs.ts`): the AI, the local request classifier's class (`coding`,
`writing`, … never the text), whether it finished, how long, tokens, the run's priced cost (the usage store prices a built-in
run with the model's own price; an external agent's cost is unknown and an unpriced run is unknown, never free) and, for a
built-in run, the model. The task view (`ai.suggestion` of the task usage result) ranks the AIs from those records for the
latest request's class: only set-up external agents are candidates, Work offline removes everything off this Mac, and each local
model the built-in agent ran on is a candidate of its own (`model:<provider>/<model>`), not the one already in use.
The reason states what was learned (successes, average time, average cost, the runner-up with its record and cost, the
current AI's record) and names any candidate left out because it does not fit.

**Local fit (built).** `readLibraryModelFits` (`local-model-library-fit-node.ts`) reads the model library itself: the managed
Models folder and the added library folders (`orvletModelLibraryFolders`), each model folder's weight files (`.safetensors`,
`.gguf`; the sum of their sizes, a sparse file at its declared size) and its `config.json` (layers, KV heads, head size, context
window). It runs the library's own `estimateModelFit` with the Orvlet Engine's overhead against this Mac's physical memory,
caching per model path, revision (size and time) and memory size. A local model whose estimate is `too-large` is never
suggested; a library model that is not on disk is not weighed. Nothing is loaded, downloaded or written.

**Chip and switch (built).** `AiSuggestionChip` (`v4-ai-suggestion`) sits above the composer: the suggestion, its reason,
"Switch to X" (the user's own action: an agent switch, or `switchModelConfig` for a library model) and "Turn off
suggestions". The off switch is per task (session entry `ai_suggestions`, command `setTaskAiSuggestions`) and can be turned on
again in the task's cost view. Verification: `packages/shared/test/aiOutcomeHistory.row3233.test.ts`,
`localModelLibraryFit.row3233.test.ts`, `tests/fixtures/ai-suggestion-real-app.row3233.mjs` (real Electron: a sparse 4 TiB model
in the disposable library is excluded by the app's own estimate, the cheaper of two equal AIs wins and the reason shows both
costs).

## Stories

Rows are stable ledger ids. Rows 3222 to 3233 carry the app label `Multi-AI Chat (epic)`, as do 3234 to 3236; the other rows
join as members and keep their own label.

| Story | Row |
| --- | --- |
| End-to-end acceptance scenario (below) | 3222 |
| App-owned conversation across AIs | 3223 |
| One capability description for every AI | 3224 |
| One timeline for every AI, with per-turn attribution | 3225 |
| AI picker in the composer | 3226 |
| Switch AI mid-task with a budgeted handoff | 3178 |
| Return to an earlier AI: resume its session with what changed | 3227 |
| Agent task-control tools: wait, interrupt, search, organize, transfer, queue | 3176 |
| Delegate to any AI, with wake-ups, status and cancel | 3206 |
| Offer the orchestration tools to external agents | 3100 |
| Child work as read-only views in the timeline | 3103 |
| Fork, merge back and side chats across AIs | 3207 |
| One prompt to several AIs | 3141 |
| Scriptable thread control from the CLI | 3029 |
| Local and Apple models as full participants | 3228 |
| Rooms, Compare, Council and Work chat on the same conversations | 3229 |
| Privacy and safety across AIs | 3230 |
| Usage and budget across AIs | 3231 |
| Restart, reconnect and remote workspaces | 3232 |
| Suggest the right AI for a turn | 3233 |
| Every T3 Code provider works in Orvlet | 3234 |
| Provider instances: several configurations of one agent | 3235 |
| Codex and Claude without a separate adapter install | 3236 |

## Rooms, Compare and Council on a conversation (row 3229)

"Ask other AIs…" in the conversation dock opens one dialog on the open conversation. The user picks Room, Compare or
Council and enters a question. Room and Compare pick their models in the dialog.

- **History as input.** `buildConversationSeed` (`packages/ui/src/lib/conversationBridge.ts`) takes the conversation's
  user and assistant messages from the existing export collector, so private `!!` shell turns are already out and secrets
  already masked. Whole messages only, newest first up to 12,000 characters, put back in order, with a line saying how
  many older messages were left out. The question is appended untouched. Nothing is a summary written by an AI.
- **Room**: `RoomConfig.origin` (`{ sessionId, workspaceKey }`) records the conversation; the seed is the room topic;
  round-robin, `tools.mode: "off"`, so nobody runs tools in a Room by default. **Compare**: a side-by-side comparison whose
  prompt is the seed; its stored `origin` (`{ sessionId, workspaceKey }`) records the conversation (row 3229).
  **Council**: the dialog carries the seed, preset and origin to the dedicated Council workspace, where the user chooses
  configured seats and starts a blind round. The Host owns the room and comparison. See `specs/model-council.md`.
- **Result back.** "Bring back to conversation" appends a quoted note (room verdict, summary and each speaker's last
  position; or each comparison answer) to that conversation's message box through
  `dispatchComposerAppend`. Nothing is sent by the action; it goes out with the user's next message, like a side chat's
  bring-back. A room that has an origin also offers it in the Rooms view menu. The Council workspace's
  **Send to chat** returns the Chair verdict to the originating composer.
- **Remote workspaces** are refused, as for Rooms and comparisons today. Workspace identity is passed through unchanged.
- **External agents** take part only as far as a plain text request can reach them: the pickers list configured model
  providers (including local Engine and Apple models). An installed external agent is not offered as a room or council
  seat, because a Room turn is a text generation with no tool loop and an ACP agent has no such mode. Seating one is
  left to the delegation stories (3206).

## Wave 1 proofs and remaining seams (rows 3223–3225, 3228, 3229, 3232)

- **Timeline icon (row 3225).** A turn's AI line draws the provider mark through the existing
  `AgentProviderIcon` path, keyed by the attribution's integration (an instance shows its
  integration's mark, never a borrowed brand), beside the same text label for every AI. The icon is
  decorative; the label is the accessible name. A child finishing is a child event and never
  completes the parent turn (held by `ai-timeline.test.ts`).
- **Delegation participants (row 3228).** A delegation target is chosen from the model catalog the
  Host builds from the provider registry (`ModelCatalogPort`). That catalog is never filtered by
  provider kind: Orvlet Engine models and Apple Foundation Models are ordinary entries, so
  `subagent_model`, forks (a fork is a child on a chosen model) and fan-out can name them exactly
  like a cloud model, subject only to the same disabled/offline facts every entry carries. When a
  local model's memory lease is refused, the refusal names the reason and up to three other enabled
  models of that provider the user can try instead; it never claims an alternative fits.
  The refusal explicitly says these candidates still need memory admission. If there are no
  other enabled models, it says so and offers freeing memory and retrying rather than silently
  omitting alternatives. This message does not acquire speculative leases or change the governor.
- **External agents in Rooms and Councils (row 3229).** Capability gate first:
  `externalAgentRoomEligibility` in `@orvlet/shared/ai-capability-limits` reads one capability
  description and says whether an external AI may take a Room or Council seat, and why not when it
  may not. A seat needs streamed text and prompt input; because nobody runs tools in a Room by
  default, a seat also needs tool calling `off`, with a reported capability source. Relayed approvals alone do not prove that all tools
  can be suppressed: agents can execute tools that never request permission. Such agents must
  remain ineligible until the delegation adapter enforces a tool-suppression contract. Seating runs through the delegation path (a child task on that AI), not
  through the model loop. Compare and Council started from a conversation persist their `origin`
  (`{ sessionId, workspaceKey }`, with `workspaceKey = workspaceIdentity?.trim() || workspacePath`)
  on the stored comparison, as a Room already does.
- **Pending child wake-ups (row 3232).** A background child result is admitted to the durable
  session-input ledger (`backgroundNotification`) before it is delivered. After a restart or
  reconnect, an admitted wake that was never promoted is restored as a task-notification command
  under its original command id, in admitted order with restored queued inputs, through the same
  runtime `CommandInbox`; it is not silently discarded. A wake for a task the user stopped stays
  `wake: false` across the restore. Stale-branch and shutdown drops are unchanged. Remote session
  ids and workspace identities ride on run records (`remoteSessionId`, `workspaceKey`); state is
  never merged because two filesystem paths match.

### Worker resume completion fence

The existing child session's active-turn lock covers interruption resolution and the entire
asynchronous resume. Install that lock before persisting the resolution; release it if resolution
fails, or after the continuation settles. Parent completion admission waits while this child lock
or its runtime turn is active, in addition to the unresolved ended-interruption check. Thus the
old shutdown cancellation cannot consume the stable completion ID while a replacement assignment
anchor/run is being created. Ordinary user cancellation without a pending resume still delivers
its existing no-wake result. Stable notification deduplication and CommandInbox ordering stay
unchanged. Restart acceptance requires the resumed local terminal result in the parent's promoted
notification text, not merely a marker file or a promoted completion ID.

## Acceptance scenario

In the real desktop app, on one task, with no manual copying:

1. Start on a local Orvlet Engine model and make a change in a real project.
2. Switch to an installed external agent. It knows the earlier work, the timeline shows the handoff and
   who answered each turn, and the handoff record names what was and was not transferred.
3. That agent delegates two children in parallel: one to a different external agent in its own worktree,
   one to a local model. Both appear as child tasks. The parent wakes with both results.
4. Fork the conversation to a third AI, then merge the result back.
5. Switch back to the first AI. It resumes its own session and sees only what changed.
6. Quit and restart the app mid-delegation. Nothing is lost, and the wake-up still arrives.
7. Turn on Work offline: cloud and external AIs say why they are unavailable, and the local model
   continues the same conversation.

Usage for every AI in steps 1 to 7 is visible on the task. If a provider cannot be authenticated on this
Mac, that step uses a fake ACP agent and the row stays Partial with the exact owner step.

## Order

1. Foundations, in order: app-owned conversation, capability description, one timeline. Nothing else
   starts until these merge, because every other story depends on them.
2. Switching: picker, switch, resume.
3. Combining: control tools, delegate, external tools, child views, fork and merge, fan-out, CLI.
4. Orvlet's tech: local and Apple models, Rooms and Compare, privacy, usage, restart, suggestions.
5. The acceptance scenario.

## Related

`specs/external-agents.md`, `specs/acp.md`, `specs/provider-neutral-models.md`, `specs/model-rooms.md`,
`specs/multi-model-comparison-chat.md`, `specs/model-council.md`, `specs/agent-teams.md`,
`specs/forked-subagents.md`, `specs/agent-handoff-checkpoints.md`, `specs/restricted-profile.md`,
`specs/offline-mode.md`, `specs/tool-approvals.md`.

## Text-only external participants (rows 3228–3229)

The existing task facade creates each external Room, Compare or Council turn as an ordinary
workspace-owned task with an immutable `executionRole: "text-only"` binding. The runtime persists
and restores this narrowing role. It cannot switch to another agent or a built-in model; changing
a normal task's permissions never adds this role or removes it. The existing CommandInbox admits
the prompt; terminal outcomes and transcript reads remain task-owner operations. Cancellation stops
that exact child, and a stale room run never consumes its result. No second task or process manager
is introduced. Existing local-workspace restrictions and origin/bring-back remain authoritative.

Pi RPC implements the role using an explicitly loaded extension whose pre-tool hook blocks every
agent-issued tool, including reads, without a permission dialog or fallback. Normal Pi tasks retain
the current read/approval behavior. Other protocols refuse this role before launch until they can
enforce the same restriction. Capability `tools.calling: "off"` follows the enforced role and launch
protocol; an agent name, a prompt request, or relayed approvals cannot establish it. A new role task cannot adopt an ordinary preexisting native session; it may resume its own stored
role binding. It never enables project trust, extensions, skills or MCP tools.

Participant targets travel through runtime-validated public schemas. The existing RoomEngine and
comparison service retain snapshots, ordering, budgets and results; external execution is only an
adapter to the ordinary task owner. History is bounded and privacy filtered by the existing
conversation bridge. Results use the existing bring-back action. Local Engine/Apple models continue
through normal model selections and existing native memory admission, including offline routing.

### Native local-model admission before dispatch (row 3228)

For an Engine chat target, the existing provider authentication owner takes the broker lease and
asks the existing Engine supervisor to load/admit the selected model before returning its live
endpoint to the requesting runtime. This is native EngineGovernor admission, not a catalog-size
estimate or a synthetic broker answer. The Engine retains weight and per-turn context authority.
A native load refusal returns its reason and configured alternatives without publishing endpoint
credentials. BERT task checkpoints keep their existing dedicated native admission path.
Apple models retain the Foundation Models framework's availability and request admission; no
Engine memory reservation or Apple entitlement is fabricated for them. Every ordinary request,
including a switched run, delegated worker, fork and fan-out task, uses these existing owners.

Flat provider/model creation and switching retain the target model's resolved valid reasoning level in the published selection (including `none` and `disabled`). The existing model-configuration owner must not overwrite it with an incomplete selection before the durable first input runs. This applies equally to public external-agent callers and the composer.

The external thread bridge resolves an explicit provider/model through its workspace Host model-selection service, then binds that complete selection to `firstInput`. Flat creation config remains a seed, not a substitute for the immutable submitted selection. A missing or unavailable target fails before task creation.
