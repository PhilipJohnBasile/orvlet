# Orvlet settings, commands and shortcuts reference

Generated from Orvlet's specifications for the bundled Orvlet guide skill. Each entry names its
source as `specs/<file>.md § <section>`; cite that source in answers.

## Account connectors (the user's own mail, files, Slack, Microsoft 365 and Google) — Approvals

Source: specs/account-connectors.md § Approvals

- `AccountRead` asks before reading, in every mode including Full access (`fullAccessAsks`), unless
  a project allow rule covers that account and resource. Its "Always allow in this project" stores
  exactly one rule with the key `AccountRead` and the content `<accountId>:<resource>`, where the
  resource is `mailbox/<name>`, `channel/<id>` or `path/<folder>/*` (the folder of the file or the
  listed folder). A rule `<accountId>:*` (added in Settings → Command sandbox → Permission rules)
  covers the whole account. Plan mode allows the read after asking like any read-only tool.
- `AccountWrite` asks every time in every mode, Full access and Plan included, and offers no
  "always" choice (`alwaysAsk`, `askOptions.allowAlways: false`); Plan mode denies it. The approval
  names the account (label and identity), the operation and the exact resource (recipients,
  channel, path or contact) and shows the complete content. A denied call sends nothing. A
  `contact_update` shows the contact's address book and every field it will replace; a `409`/`412`
  conflict is refused without retrying or forcing the write (`specs/carddav-contacts.md`).
- A task started by an automation trigger runs in Ask before changes; it has the same approvals.

## Account connectors (the user's own mail, files, Slack, Microsoft 365 and Google) — Microsoft 365 and Google sign-in (row 787)

Source: specs/account-connectors.md § Microsoft 365 and Google sign-in (row 787)

- **The user's own app.** Microsoft: an Entra app registration with the "Mobile and desktop
  applications" platform and the redirect URI `http://localhost` (Microsoft accepts any port for it).
  Google: a Google Cloud OAuth client of type "Desktop app"; Google issues a client secret for it
  that is not confidential but is required, and it is stored as a secret.
- **Before consent.** **Sign in…** first shows, without contacting anything: the client ID, the
  authorization endpoint (the source), the tenant (Microsoft), the account hint, every scope with a
  plain-English line, and the redirect address. Only **Continue in browser** starts the sign-in.
- **The flow.** Authorization code with PKCE (S256) and a random `state`, the system browser, and a
  one-time loopback listener on `127.0.0.1` (an ephemeral port, the path `/callback`, 10 minutes,
  one code) owned by the Host. Starting a sign-in snapshots the account's initial OAuth generation
  (`oauthGrant.id`, `identity`, `refreshToken`, OAuth client settings and client secret) and writes
  an active per-account `attemptId` claim (`accounts.json.signin-<hash>.json` plus in-process
  attempt state) under the transition lock; `cancelSignIn`, `remove`, a newer `startSignIn`, or an
  OAuth settings/client-secret edit invalidates that claim and aborts any superseded local attempt.
  The code is exchanged at the service's token endpoint and the Host reads the signed-in identity
  (Graph `/me`, Google `userinfo`) outside the store  …

## Agent Client Protocol (ACP) server — Models

Source: specs/acp.md § Models

- New sessions use the user's configured default model (Settings → Default models), read from the
  provider configuration through the provider registry. The ACP server never writes the provider
  configuration and never selects a model silently.
- `--model <provider>/<model>` (split at the first `/`) selects the model for new sessions of this
  process. The registry must know the model; otherwise the command exits with an error before
  answering anything. Like a model picked in the model menu, it gets the model's highest reasoning
  level (`completeNewModelSelection`).
- Without a default model and without `--model`, a prompt fails with the runtime's own error.

## Activity ledger — Interface

Source: specs/activity-ledger.md § Interface

Settings → Audit log → **Activity ledger**: search box, kind filter, count, entries with their undo note and **Forget**, **Export signed**.

## Advisor model — Cost

Source: specs/advisor-model.md § Cost

- The advisor request is priced like every other request with the advisor model's own price
  (`specs/model-cost-and-budgets.md`). It is recorded in the usage store with query source
  `advisor`, so the task total, `/cost` (per model) and Settings → Usage include it, and a goal or
  automation cost budget counts it.
- The tool row shows the advisor's model, its tokens and its cost (`—` when the model has no price),
  using `formatCostUsd`.

## AG-UI endpoint agents (loopback task sources) — Catalog and Settings

Source: specs/ag-ui-agents.md § Catalog and Settings

- The entry schema requires exactly one of `command` / `aguiUrl` and validates the endpoint with the
  loopback rule; `args` and `env` do not apply to endpoints and are not sent to them.
- Settings → Coding agents shows **Add AG-UI endpoint** next to **Add agent**; the form then asks for
  the endpoint URL instead of command/arguments/environment. Nothing here starts, stops, installs or
  probes an agent.
- The Agent menu lists endpoint entries as available and shows the URL where ACP entries show a
  command line.
- The composer's **Use a separate worktree** option is not offered for an endpoint agent, and the
  binding created for an endpoint task always records `useWorktree: false`: Orvlet cannot choose the
  working directory of a process it does not start. The workspace path is instead sent as run
  context (below).

## Optional self-declared age band with visible correction (row 1530) — Product wiring (2026-10-18)

Source: specs/age-band-row1530.md § Product wiring (2026-10-18)

The Host owns the file through the system service: `createAgeBandAccess` (`packages/services/src/system/ageBandSettings.ts`) exposes `getAgeBand` (fresh `ageBandView` on every read), `declareAgeBand`, `removeAgeBand` and `getAgeGate` — the named gate consumer, `evaluateAgeSensitiveGate` over a fresh read. Settings → Privacy & network → Age band (`AgeBandSettingsGroup`, `useAgeBand` hook) renders the view model verbatim, including `self-declared, not verified` and the uncertainty copy, with Declare / Correct / Remove actions. Older hosts without the methods simply do not show the group.

## Pre-run agent boundary list contract card and atomic kill switch — Ownership and architecture

Source: specs/agent-boundary-list-contract.md § Ownership and architecture

- **Pure contract compiler and exporter (`packages/shared/src/boundary-list-contract.ts`, exported as `@orvlet/shared/boundary-list-contract`)**:
  - Deterministically derives a canonical `AgentBoundaryListContract` directly from active policy inputs:
    - Subject metadata: `subjectKind` (`"autonomous-task" | "scheduled-automation"`), `subjectId`, `subjectTitle`, `workspacePath`, `workspaceIdentity` (resolved as `workspaceKey = workspaceIdentity?.trim() || workspacePath`).
    - Active OS sandbox policy (`CommandSandboxPolicy`, `CommandSandboxEnforcement`, additional project folders).
    - Network allowlist and Work Offline state (`offlineMode`, `network` mode, resolved `allowedDomains` + `COMMAND_SANDBOX_NETWORK_PRESETS`, Unix-domain socket rules).
    - Permission mode and approval gates (`PermissionApprovalMode`, `OrvletProjectPermissionRules`, `outsideReads`, `outsideWrites`, `deletions`, `autoReject`, secret-file read guard).
    - Enabled connectors (e.g., Apple data connectors and account connectors, marking always-ask tools such as `messages_send` and offline-blocked network tools).
    - Active MCP servers and per-server tool allow/deny filters.
  - Computes a canonical lowercase 64-hex SHA-256 `fingerprintSha256` over the normalized contract payload (pure FIPS 180-4 implementation safe in Node, Electron renderer, and Web without `node:crypto`). Any change to sandbox, network, offline mode, permission rules, connectors, or MCP tool filters immediately changes `fing …

## Agent launchers: other coding agents on a local model — The Orvlet Engine (agent keys)

Source: specs/agent-launchers.md § The Orvlet Engine (agent keys)

- **Key**: `orvlet-agent-` followed by 64 lowercase hexadecimal characters (256 random bits), minted
  by Main for one launcher target when the user launches or applies Set up for that target against
  the Engine. Launch and Set up reuse that target's key. Main stores it sealed with OS-backed
  credential encryption (Keychain key through Electron `safeStorage`, like the LAN sharing key) in
  `{home}/.orvlet/v2/engine-agent-keys.json`
  (`{ version: 1, keys: [{ id, targetId, label, createdAt, sealedKey, sha256 }] }`, mode 0600, at
  most 32 keys; written to a temporary file in the same folder and renamed, and the temporary file
  is removed when the write or the rename fails). Without OS encryption no key is minted (fail
  closed). The plain key goes only into
  the launched process's environment or the target's own configuration file written by **Set up**.
  It never reaches the renderer except through an explicit **Copy key** action. The command preview,
  prepared-launch result, check record, status, and logs redact it.
- **Revocation**: Settings → Coding agents lists the agent keys (target, label, created) with
  **Copy key** and **Revoke**; revoking replaces the engine's agent-key set so the key and streams
  it authenticated stop working. **Restore** of a set-up target also revokes its key.
  What the agent then sees depends on the engine's other keys (`specs/orvlet-engine-api-keys.md`:
  the gateway runs while at least one key of either kind is set). With another agent  …

## Agent launchers: other coding agents on a local model — Terminal agents (their own settings)

Source: specs/agent-launchers.md § Terminal agents (their own settings)

Settings → Coding agents → **Run in a terminal** lists coding agents installed on this Mac and
starts one, as it is, in an Orvlet terminal tab of the active local project: the agent uses its own
sign-in, model choice and configuration, exactly as when the user types its command in a terminal.
Orvlet passes no endpoint, model, key or flag, writes nothing and reads none of the agent's files.
This is how agents that cannot use a local model (for example Cursor Agent, GitHub Copilot CLI or
Amp) run beside Orvlet, and how any launcher target runs with its own settings.

## Agent launchers: other coding agents on a local model — Verification

Source: specs/agent-launchers.md § Verification

- `packages/services/test/agentLaunchers.test.ts`, pure part: catalog, endpoint validation (public
  hosts, credentials, query refused), protocol gating, launch argv/env per target, the TOML block
  writer (append, replace, conflict, keeps bytes), JSON writers (keep unknown keys, refuse JSONC),
  YAML writer (keeps comments), Anthropic base URL without `/v1`.
- `packages/services/test/agentLaunchers.test.ts`, Host part (temporary HOME, fake agents on `PATH`,
  a fake OpenAI-compatible model server on 127.0.0.1): detection, prepareLaunch refusals
  (not installed, public endpoint, needs Set up, remote/missing folder), a launch taken once and
  expiring, preview/apply/restore with backups (file created, file changed since preview, changed
  since set up and **Restore anyway**), and Check running fake `opencode`, `codex`, `pi` and
  `claude` programs that read the configuration Orvlet produced and call the fake server, recording
  passed and failed results.
- `packages/services/test/terminalAgents.test.ts`: the terminal agent catalog (unique ids and
  commands, at least 25 entries), detection of fake agents on `PATH`, and refusals (unknown id, not
  installed, remote identity, missing folder). A fake executable for every catalog command is
  prepared and taken through the Host launch handoff, checking its resolved path, empty argv, local
  working folder, title, terminal type and filtered environment. One representative fake agent is
  also run by the real terminal service in a  …

## Agents page — Where it lives

Source: specs/agent-manager.md § Where it lives

- The Agents page is a full-page view of the main window (`WorkspaceMainView` `agent-manager`), like
  Automations and the plugin store. It replaces the conversation area; the sidebar stays.
- It is **not** a separate native window. A separate `BrowserWindow` has no Local Host of its own, so it
  would need Main (or another window's Host) to relay task state, which would make Main an owner of
  task state and add a second path for commands (see "Ownership" below). Each main window therefore
  has its own Agents page, which shows the projects and remote hosts of that window.
- Entry points, all running the same handler:
  - **Window → Agents** in the native menu (all platforms). On macOS the Window menu keeps
    Minimize, Zoom, Bring All to Front and the system's open-window list; elsewhere Minimize and Close.
  - The shortcut `openAgentManager`, default ⇧⌘E / Ctrl+Shift+E, a window-channel entry of
    `SHORTCUT_COMMANDS` (rebindable in Settings → Shortcuts, same conflict check). ⇧⌘E is not used by
    another default, is not reserved and is not a macOS menu reservation.
  - **Open Agents** in the command palette (Navigation section, with the shortcut).
  - An icon button in the sidebar's navigation row, next to Automations and Plugins, with the tooltip
    and accessible label "Agents" (and the shortcut in the tooltip). It is pressed
    (`aria-pressed`) while the view is shown.
- Opening it when it is already shown moves focus to its task list. Escape in the list, or openi …

## Agents page — Actions

Source: specs/agent-manager.md § Actions

- **Open** (Enter): opens the task through the normal task selection path (unread clearing,
  temporary-chat confirmation), which returns to the conversation.
- **Stop** (⌘. / Ctrl+.): only while the task can stop (`control.canStop`). Sends the same `stop`
  command as the conversation's stop button, with `expectedForegroundExecutionId` from `activeWorks`
  and the snapshot's `logEpoch` as `baseLogEpoch`, so a Stop rendered from an earlier run of the
  task is answered `stale` instead of reaching a restarted agent process (`specs/dots.md`, "Owner
  fencing of live controls").
- **Approve once** / **Deny** for a pending tool approval: the request's plain-English summary and
  subject are shown (`permissionPresentation.ts`). Only the first primary one-time allow and one-time
  deny options are offered (`resolvePermissionShortcutOption`). Full access, "always" rules, custom
  options and options that need a separate confirmation are never offered here; when the request has
  no one-time option, the panel says so and offers **Open** instead. The window shortcuts ⇧⌘Y / ⇧⌘X
  act on the selected entry while the Agents page is shown.
- **Reply** to a question: a simple input request shows its options and, when it accepts free text, a
  text field (a password field for sensitive input). A structured question (AskUserQuestion) uses the
  same question form as the conversation (`ElicitationDialog`). A plan approval (`ExitPlanMode`) is not
  answered here, because its choices change the …

## Agents page — Keyboard and VoiceOver

Source: specs/agent-manager.md § Keyboard and VoiceOver

- The task list is a `listbox` (one tab stop). ↑/↓ move the selection, Home/End jump to the first or
  last entry, Enter opens, ⌘. stops, ⌘⌫ archives, Escape returns to the conversation. Selection is
  kept by entry key when entries reorder.
- Each option's accessible name reads title, status, project, model, elapsed time, current step,
  tokens, changed files, branch and subagent count. Status is always text, never color alone.
- The count summary is a polite live region, updated only when a count changes.
- Buttons in the detail panel have visible labels; their tooltips name the shortcut.

## Agents page — Keyboard and VoiceOver

Source: specs/agent-manager.md § Keyboard and VoiceOver

- Each column is a `listbox` labelled with its name and card count; each card is an `option`. The
  board has one Tab stop, the selected card (roving `tabindex`, real focus).
- ↑/↓ move within a column, ←/→ move to the nearest non-empty column at the same position (clamped),
  Home/End jump to the first or last card of the column. Enter opens, ⌘. stops, ⌘⌫ archives,
  ⇧⌘Y / ⇧⌘X answer the selected card's approval once, Escape returns to the conversation.
- An empty column shows "No tasks" and is skipped by ←/→.
- A drag target announces nothing by itself; after a drop the task's completion is announced like
  the detail panel's button.

## Agent memory: store, tools, layers, consolidation and providers — Ownership and invariants

Source: specs/agent-memory.md § Ownership and invariants

- **Owner.** The CLI runtime of the task owns its memory folder through the file store
  (`core/src/memory/store.ts`); tools and the extraction agent go through the runtime's
  `FileSystemPort`. There is no second cache: every tool call reads the files it needs.
- **Containment.** Every path the store touches is `<memoryRoot>/<name>.md`,
  `<memoryRoot>/archive/<name>.md`, `<memoryRoot>/MEMORY.md` or `<memoryRoot>/.memory-state.json`.
  Names are slugs (`[a-z0-9][a-z0-9-]{0,63}`); anything else (`../x`, `/abs`, `a/b`, a name that
  resolves outside the folder or through a sensitive segment) is refused before any I/O. The
  existing rule for Write/Edit (`memory-file-permission.ts`, only `.md` inside the folder, never
  `.git`, `hooks`, `.orvlet`, …) is unchanged. A memory file, the index or the `archive/` folder
  that is a symbolic link resolving elsewhere, or a hard-linked memory file, is refused for reads
  and writes (`core/src/memory/store-guards.ts` compares the resolved path of every component
  with the folder's own resolved path), so a link planted in the folder can neither leak an
  outside file into recall nor redirect a write or an archive copy outside it.
- **Lossless format.** A memory file keeps the existing frontmatter (`name`, `description`,
  `metadata.type`); the store adds optional `metadata.layer` and `metadata.salience` and keeps
  every other key and the body byte for byte when it rewrites a file (YAML document editing, not a
  re-serialization of a pars …

## Agent memory: store, tools, layers, consolidation and providers — Ranking (recall)

Source: specs/agent-memory.md § Ranking (recall)

**Automatic recall.** The same ranking also runs without a tool call at the start of each user
turn, with a stricter relevance bar, and adds at most three clearly matching memories to that
turn's request as a `relevant_memory` reminder with a "Recalled from memory" marker in the
conversation (`specs/memory-auto-recall.md`, Settings → Memory → Recall relevant memories
automatically). It shares `.memory-vectors.json` and the usage counts with `MemoryRecall`.

## Agent memory: store, tools, layers, consolidation and providers — Real-model acceptance: cross-session memory and folder RAG

Source: specs/agent-memory.md § Real-model acceptance: cross-session memory and folder RAG

- `apps/orvlet-cli/packages/bootstrap/test/memory-rag-acceptance.test.ts` (default run): the
  scenario with a scripted model that answers only from what its requests contain (it finds the
  codename in its context or through MemoryRecall, and copies the KnowledgeSearch reference), so a
  broken recall or citation path fails the checks. Controls: with memory off the recall check fails;
  a model that cites only `[1]` fails the citation check.
- `apps/orvlet-cli/packages/bootstrap/test/memory-rag-real-model.test.ts` (opt-in, skipped by
  default): the same scenario with a real model, either the Orvlet Engine with a cached model
  (`ORVLET_ENGINE_TEST_MODEL_HOME`, nothing is downloaded) or an OpenAI-compatible server already
  running on a loopback address (`ORVLET_MEMORY_RAG_BASE_URL`, `ORVLET_MEMORY_RAG_MODEL`). Non-loopback
  endpoints are refused. With `ORVLET_MEMORY_RAG_RECEIPT_DIR` it writes `receipt.json` and the
  recorded exchanges (`exchanges.jsonl`). The test passes only when every check passes; a model that
  does not save, recall or cite is a failed run, not a skipped one.
- These runs use the desktop agent and the production Host services without the Electron window.
  The Electron leg is `scripts/verify-memory-rag-real-model.mjs`
  (`tests/fixtures/memory-rag-real-model-ui.mjs`): the source app in a disposable profile, the
  model behind the same recording relay (`--base-url` and `--model` for a loopback server,
  `--engine-home` for the Orvlet Engine with a cach …

## Main-agent profiles — Isolated provider setup

Source: specs/agent-profiles.md § Isolated provider setup

Settings → Model providers exposes Profile provider setup for an existing task created with
`providerIsolation: profile`. The existing provider settings service owns the command. The Host
verifies the task belongs to the full requested workspace identity, reads its persisted profile
snapshot and derives the opaque home itself. It never accepts a home path or credential scope
from the renderer. User profile homes remain shared across that user's workspaces; project homes
include the workspace identity. A remote identity never reduces to its filesystem path.
The renderer routes setup through the workspace's existing service endpoint and preserves its
remote session ID through listing, loading and saving. Reconnection replaces that endpoint and
clears the transient key input before another scope becomes editable.

## Main-agent profiles — Orchestrator

Source: specs/agent-profiles.md § Orchestrator

| Route             | When                                                                 | How                                                                 |
| ----------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Plain answer      | A question it can answer from the conversation and general knowledge | Answer directly                                                     |
| Direct work       | One focused change or investigation in the project                   | Use its own tools as usual                                          |
| Explore subagent  | A broad question about the codebase                                  | The `Agent` tool with the built-in Explore subagent                 |
| Research workflow | A question that needs web sources                                    | The `deep-research` skill and `CreateWorkflow`, as `/research` does |
| Teamwork workflow | A change across several independent parts of the project             | The `teamwork` skill and `CreateWorkflow`, as `/teamwork` does      |

## Main-agent profiles — Default agent for new tasks

Source: specs/agent-profiles.md § Default agent for new tasks

Settings → **Agent behavior** → **Default agent for new tasks**: **Default**, **Orchestrator**, or
**Bot** when the user's bot is set up and enabled (`defaultAgentProfileId` in app settings accepts
`"default"`, `"orchestrator"` or `"dot"`; absent or invalid means `"default"`). The app setting is
the single owner of this default; the composer draft store mirrors it only for drafts without an
explicit profile choice. New-task drafts start with that profile in the Profile menu; the user can
still pick another profile for a draft, and after a task is created the draft returns to the setting's
profile (instead of Default). The Orchestrator declares no permission mode, so starting a draft
with it never changes the mode. The Bot uses the user's saved Bot instructions and still follows the
normal permission and approval rules. If Bot is later turned off, its saved default remains in
settings; drafts without an explicit profile choice continue to carry it and task creation is
refused by the existing Bot profile availability check until Bot is turned on again or the user
chooses another default. A remote
workspace whose agent does not advertise
`runtimeCapabilities.agentProfiles` keeps refusing profiled tasks as before; the draft then shows the
refusal and the user can choose Default.

## Main-agent profiles — Per-agent memory in the editor

Source: specs/agent-profiles.md § Per-agent memory in the editor

Settings → Subagents edits a profile's `memory` field (design idea from Osaurus agents with their
own memory; no code was copied). It already worked when written by hand; the editor now shows it and
keeps it on save (before, saving a profile from Settings dropped a hand-written `memory:` line).

## Main-agent profiles — Automatic compaction

Source: specs/agent-profiles.md § Automatic compaction

- Frontmatter `autoCompact`: a percentage of the model's safe input budget (`autoCompact: "60%"`,
  1–100, the same scale as Settings → Agent behavior → Automatic compaction) or a token count
  (`autoCompact: "40000"`, 1,000–10,000,000; a number works too). Anything else is ignored and the
  agent uses the global setting. An agent without the field uses the global setting.
- It applies only to that agent's runs as a subagent: the child runtime's compaction policy is the
  parent's (enabled, strategy, attachment budget) with the threshold replaced — a percentage
  replaces the global percentage, a token count fixes the threshold and is capped at the model's
  safe input budget. The parent task's threshold is unchanged. A change to the global percentage
  after the subagent started does not reach that run.
- Settings → Subagents shows it as **Automatic compaction** (empty means the global setting); the
  editor writes `autoCompact: "<value>"` and keeps it on save. Project and user agents both may set
  it: it only changes when that agent's own context is summarized.
- Context meter: every model request of a task's own turns (`main_turn`) and of a subagent's own
  session (`subagent`) carries `autoCompactThresholdTokens` on its `model_complete` event (the
  prompt size at which that runtime's automatic compaction starts, computed with the same policy as
  the compaction decision; absent when compaction is off or the window is unknown), and a
  subagent's own requests also carry  …

## Main-agent profiles — Revisions

Source: specs/agent-profiles.md § Revisions

Profile files edited in Settings → Subagents keep a revision history (design idea from DSH agent
presets with revisions; no code was copied).

## Main-agent profiles — Agent provisioning manifest

Source: specs/agent-profiles.md § Agent provisioning manifest

User-owned specialist agents (specs/dots.md, "Specialist bots for organizations") are provisioned
locally, not through any vendor management service, directory or device-management account. A
colleague or an IT team hands over a **provisioning manifest**: a JSON file the user reviews, imports
and activates in Settings → Subagents. Nothing is fetched, no account is created and nothing is
contacted. Hardware provisioning and third-party agent-management consoles are outside this product.

- Format (`packages/shared/src/agent-provisioning.ts`, runtime-validated, strict): `format:
  "orvlet.agent-provisioning"`, `version: 1`, `organization: { name }` and up to 64 `agents`. An
  entry carries a profile's portable fields only: optional `id`, `name`, `description`,
  `systemPrompt`, `color`, `tools`, `disallowedTools`, `skills`, `promptProfile`,
  `defaultPermissionMode`, `permissionMode`, `maxTurns`, `memory`, `modelSelection` and
  `credentialReferences`. Entries are validated one by one, so one invalid entry does not block the
  others.
- **Stable local identity.** `id` is a UUID assigned on this Mac the first time a profile is
  exported or imported, kept in `<storage root>/agent-provisioning.json` with the profile's
  provenance (organization label, provider references, imported, pending activation) and reused by
  every later export, across restarts. It is never an organization account or directory id. An entry
  whose `id` already belongs to a different local profile is `invalid`; a keep-both copy gets a new
  identity.
- **The organization name is a label**, shown as "not verified". It grants nothing and is only used
  to recognize which profiles a manifest provisioned when revoking.
- A manifest can only narrow. `defaultPermissionMode` other than `ask` and `permissionMode` other
  than `plan` (so `full`, `edit` and `auto`) are refused; an import never changes permissions,
  approvals, tool grants or the user's default mode. Export drops a hand-written wide …

## Agent prompt-fit preflight (row 3081) — Behavior

Source: specs/agent-prompt-fit-preflight-row3081.md § Behavior

Before Settings → Coding agents launches an installed external agent (Claude Code, OpenCode, Codex
CLI, Pi) against a local model, Orvlet shows how much of the loaded model's usable context that
agent's startup prompt (instructions plus tool definitions) takes:

## Agent prompt-fit preflight (row 3081) — Built (2026-11-05)

Source: specs/agent-prompt-fit-preflight-row3081.md § Built (2026-11-05)

- `packages/shared/src/agentPromptFit.ts` (pure): estimates (Claude Code 24K, OpenCode 12.1K, Codex 9K, Pi 5.6K; labelled
  "About"), fit states (`no-model`, `fits`, `tight` at 50% of the context, `wont-fit` at 100%), the Claude Code note under
  100K, and `claudeCodeLaunchContext` (128K when the model allows and nothing smaller is pinned).
- The agent-launchers Check proxy records the size of the first matching inference request, which is the installed agent's own
  startup prompt. `check` converts it to tokens (characters / 3.6 after removing the check sentence) and stores
  `prompt-fit.json` beside `checks.json`, one entry per agent and `--version` output. `list()` returns it as
  `promptMeasurement`, so a newer agent version shows the estimate again until it is checked.
- Settings → Coding agents: each installed agent shows "About N tokens..." or "Measured N tokens (version X)...", the share of the
  chosen model's context (when the provider states one), a tight-fit line, the Claude Code note, and "No model context is known" when
  no context is stated. Launch asks first ("Launch anyway") when the prompt does not fit.

## Agent teams: roster controls, team board, hand-offs and channels — What exists (building blocks)

Source: specs/agent-teams.md § What exists (building blocks)

- Subagents: `Agent` (foreground and `run_in_background`), `SendMessage` (steers a running agent,
  resumes a stopped or finished one from its stored transcript), `TaskStop`, `TaskOutput`,
  `ListAgents`, `RespondToCoordinator` (`specs/background-tasks.md`, "Model-facing agent
  controls"; `apps/orvlet-cli/packages/cli/test/subagent-control-e2e.test.ts`).
- Desktop: the subagent directory side pane (running and ended subagents of a task, from the
  conversation projection and `useSessionSubagents`), the read-only subagent session side pane
  (the child transcript), and Stop in the Background tasks pane (`cancelBackgroundWork
  { workId: controlWorkId }`).
- `/teamwork` (`specs/multi-agent-commands.md`): a bundled skill that writes a `CreateWorkflow`
  script with a planner, parallel workers with exclusive file ownership, fixers and a report
  writer.

## Agent teams: roster controls, team board, hand-offs and channels — 1. Subagent roster actions (desktop) — implemented

Source: specs/agent-teams.md § 1. Subagent roster actions (desktop) — implemented

- **Steer and revive are one command.** `messageSubagent` goes through the parent session's
  runtime CommandInbox like `cancelBackgroundWork` (non-input command, no `baseRevision`, owner and
  lease routing unchanged). The runtime resolves the registry task whose `childSessionId` matches
  and calls the same `SubagentPort.sendMessage` path the model's `SendMessage` uses: a running
  agent receives it as a guide steer into its active turn (queued for its next tool round when no
  turn is active); a stopped, failed or finished agent is resumed in the background from its
  stored transcript. The ack result carries the delivery (`steered`, `queued`,
  `resumed_background`), and the row shows it.
- **One owner for running versus ended.** The runner registry is the only owner of a background
  subagent's running state, and it publishes that state as the parent session's
  `BackgroundTaskStarted`/`BackgroundTaskCompleted` lifecycle for every background launch path
  (Agent tool, TeamDispatch, resume, and a foreground run moved to the background): the Started
  event is appended before the launch returns, and the registry task is made terminal before the
  Completed event is appended. The directory query reads that lifecycle through the parent
  projection, so a subagent is never listed in Ended — offering Revive — while its registry task
  is still running or finalizing. An Ended row's Revive therefore always resumes in the
  background, never steers a turn that has already finishe …

## Agent teams: roster controls, team board, hand-offs and channels — 7. Orchestrator (`/orchestrate`) — implemented

Source: specs/agent-teams.md § 7. Orchestrator (`/orchestrate`) — implemented

`/orchestrate <goal>` (and `/orchestrate continue`) is a command of the bundled `orvlet-guide`
plugin (`commands/orchestrate.md`, skill `skills/orchestrate/SKILL.md`, guide plugin 0.6.0). The
task's main agent becomes the project's orchestrator: it loads the skill, reads the team board
first, plans a goal as a root card (assigned to `lead`) with sub-goal cards and dependencies,
starts workers with `TeamDispatch`, watches and redirects them (`ListAgents`, `SendMessage`,
`TaskStop`, `TeamChannel`) and dispatches again when workers finish.

The orchestrator is persistent through the board, not through a long-running process: the board is
the project's durable state, so a later task (another CLI run or a new desktop task) running
`/orchestrate continue` resumes the open cards instead of planning again. A card still assigned to
a `worker-…` that is not running in the current task belongs to a worker of an ended run; the
skill gives it back to the queue (unassign, then `todo`, each with the current revision) before
dispatching. Two orchestrators working the same board at once are not coordinated beyond the
board's revision checks; the skill assumes one orchestrator per project.

## Agent teams: roster controls, team board, hand-offs and channels — Verification

Source: specs/agent-teams.md § Verification

- `tests/team-election.test.ts`: the election from measurements (fastest tool-capable executors,
  strongest coordinator, ties, no eligible candidate), model refs with slashes, the `team.elected`
  board event (latest valid wins, invalid skipped) and the Agents page's election line.
- `apps/orvlet-cli/packages/bootstrap/test/v4-team-election.test.ts`: the real agent and a scripted
  model on 127.0.0.1 serving three models: TeamElect probes the two available candidates with real
  timed requests (an unknown model is reported, not probed), elects the slow large-context model as
  coordinator and the fast one as executor with advice that only the user switches the task's
  model, writes `team.elected` (with `taskId` and `expiresAt`) to the board file, TeamDispatch in
  that task asks first with the provider, model and notice in the prompt and, once approved, starts
  its worker on the fast model; a second task in the same project dispatches on the profile's model
  without asking; TeamElect asks even in Full access and nothing is probed before the answer.
- `apps/orvlet-cli/packages/bootstrap/test/v4-subagent-message.test.ts`: roster steer, stop and
  revive through the real agent over stdio (scripted model on 127.0.0.1); an unknown child is
  rejected with `fault.command.subagentMessageRejected.not_found`.
- `apps/orvlet-cli/packages/bootstrap/test/v4-team-worker-roster.test.ts`: in Ask before changes,
  a TeamDispatch worker is a cancellable background work with its child sess …

## Composable answer tools, timers and celebrations — Celebration (row B)

Source: specs/answer-tools.md § Celebration (row B)

`celebrate` shows `message` in a polite status region when `when` becomes true. With normal motion,
a short burst of confetti pieces (decorative, `aria-hidden`, at most 24, colored from theme tokens,
seeded positions) plays once for each change from false to true. It lasts about 1.2 seconds. When
the operating system or Settings → Appearance asks for reduced motion (`usePrefersReducedMotion`),
nothing moves: the message shows with a static badge only.

## Anthropic 5.x request compatibility — Which models follow these rules

Source: specs/anthropic-5x-compatibility.md § Which models follow these rules

Each model has **Anthropic request rules** in its settings (Settings → Models → the model →
Anthropic request rules), stored as `properties.anthropicRequestRules` in the model's personal
configuration:

## Anthropic 5.x request compatibility — Errors

Source: specs/anthropic-5x-compatibility.md § Errors

- forced tool choice: "The model rejected forced tool use (tool_choice "any" or "tool"). Set
  Anthropic request rules to Claude 5.x for this model in Settings → Models so Orvlet sends
  tool_choice "auto" with an instruction instead."
- `thinking.type` `enabled`/`disabled`: "The model rejected the thinking setting "<type>"
  (thinking.type). Set Anthropic request rules to Claude 5.x for this model in Settings → Models,
  or choose a different reasoning level."
- `between_tools` not supported, or an effort above `high` with it: "The model rejected thinking
  type "between_tools" (the disabled reasoning level). Choose a different reasoning level for this
  model."
- replayed thinking bound to a changed history (after the one repair retry): "The model rejected
  thinking blocks replayed from earlier in the conversation because the history changed
  (compaction, rewind, an edit or a model switch). Set Anthropic request rules to Claude 5.x for
  this model in Settings → Models so Orvlet removes them."

## App control tools: the agent operates Orvlet — Tools

Source: specs/app-control-tools.md § Tools

| `app_update_task` | tasks | Renames (`title`), pins/unpins (`pinned`), archives/unarchives (`archived`) or re-tags (`tags`, replaced outright; empty clears) a task of this project. |
| `app_show_pane` | view | Shows a pane of this task's window: `diff` (review changes), `terminal`, `browser` (the built-in browser tab, no URL), `plan` (the latest plan of the open task, when the task shows one) or `files` (the project's file tree). |
| `app_draft_feedback_report` | view | Opens the local Feedback dialog with an agent-drafted title and description. The dialog redacts and previews them; it never opens the browser or sends the report. |
| `app_open_file` | view | Opens a file of this project in the side pane, at `line` when given. The path must be inside the project. |
| `app_set_layout` | view | `sidebar_visible`, `sidebar_view` (`folders`, `collections`, `timeline`), `sidebar_needs_attention` (the Needs attention filter), `split` (`right`, `down`, `close`, `focus_next`, `focus_previous`; Split View, `specs/desktop-windows.md`) and `focus_window` (brings this task's window forward inside Orvlet). |
| `app_change_setting` | settings | Changes one setting of the safe list. |
| `app_open_in_editor` | view | Opens a file or folder of this project (default: the project folder) in the user's external code editor, or in the installed editor named by `editor`. Local projects only. |
| `app_reveal_path` | view | Shows a file or folder of this project (default: the project folder) in Fin …

## App control tools: the agent operates Orvlet — Worktree tools

Source: specs/app-control-tools.md § Worktree tools

- **Enabled in a trusted local project.** They work only while **Settings → Git → Agent Git rules →
  Let the agent create and list worktrees** is on (`gitWorkflow.agentWorktreeTools`, off by default,
  read by the Host on every call), only for a local project (any workspace identity other than the
  folder itself is refused, so a remote path never reaches the local Git) and only when the project
  folder is trusted for automation (`specs/tool-approvals.md`, "Folder trust"; Settings → Hooks →
  Folder trust). Otherwise the Host refuses with the reason ("The worktree tools are off…",
  "<project> is not a trusted folder…", "…local projects only") before Git runs. A Host without a
  worktree service (a plain CLI) refuses too; both tools are registered like the rest of app control
  (main tasks of a desktop or attached remote Host).
- **Approval.** Listing is read-only and never asks. `app_create_worktree` always asks, in every mode
  including Full access and Plan mode, never offers "always", an `AppControl` `tasks` allow rule does
  not skip it, the approval reviewer never approves it, and a deny rule still refuses it. The card
  reads "Allow Orvlet's agent to create a Git worktree of <project>?" with the name, the starting point
  and "Creates a managed worktree on a new branch. The project folder is not changed and no task is
  started."
- **Creation.** The Host's worktree service creates it exactly like a worktree the user makes
  (`specs/worktrees.md`): under the managed f …

## App control tools: the agent operates Orvlet — Folders and branches

Source: specs/app-control-tools.md § Folders and branches

- **`app_add_project_folder { path, reason? }`.** The prompt reads "Allow Orvlet's agent to add a
  folder to <project>?", shows the folder and the agent's reason, and says that the agent and its
  commands may then read and change files there like in the project. After approval the Host (the
  one that runs the task, so the folder is on the same machine) adds the folder through the same
  writer as Settings → Project folders (`createProjectFoldersSettingsAccess().set`, file lock,
  atomic write), with every folder rule of `specs/multi-folder-projects.md` checked as written and
  after resolving links. A refused folder (home, `/`, a secret folder, inside or around the project
  or another folder, missing, not absolute, more than 16) is reported with the rule and nothing is
  written; a folder already in the list is reported as such. The agent's next tool call sees the
  folder (the runtime re-reads the file when it changes), so a Bash `cd` or `/cd` into it is kept.
  Removing a folder stays a Settings action.
- **`app_create_branch { name, switch? }`.** The prompt reads "Allow Orvlet's agent to create the
  branch <name> in <project>?" (or "…create and switch to…") and shows the name. After approval the
  Host runs Git in the project folder (`createGitCommandProvider`, argument arrays, no shell): the
  folder must be a Git work tree; `check-ref-format --branch` must accept the name (a name starting
  with `-` is refused); an existing branch is refused (`show-ref --verify`); t …

## App control tools: the agent operates Orvlet — Safe settings

Source: specs/app-control-tools.md § Safe settings

| Key | Values | Applied through |
| --- | --- | --- |
| `theme` | `system`, `light`, `dark` | the theme store (`setTheme`), saved by the existing settings sync |
| `font_size` | integer 12–20 (px) | `setUiFontSizePx` (Settings → General font size) |
| `task_notifications` | boolean | the master Task notifications switch |
| `notification_sound` | boolean | the notification sound switch |
| `sidebar_sort` | `updated`, `created`, `attention`, `manual` | the sidebar arrangement store |

## App lock second factor (TOTP), row 3238 — Behavior

Source: specs/app-lock-totp.md § Behavior

- Off by default. Settings → Privacy & network → App lock → **Second factor (authenticator app)** has **Set up**.
- **Enrollment.** Set up creates a random 160-bit secret in Main and shows it as a QR code and as a grouped base32
  key (`otpauth://totp/Orvlet:Orvlet%20app%20lock`, SHA-1, 6 digits, 30 s). Nothing is saved until the user types a
  valid first code (**Confirm**). Cancelling, or closing Settings, drops the pending secret. Confirming saves the
  secret and shows ten single-use backup codes once, with Copy.
- **Unlock.** After Touch ID or the Mac password succeeds, Main asks for the second factor in a small window it
  owns. A current code or an unused backup code unlocks; Cancel or closing the window keeps Orvlet locked. The
  window has no preload and no network; it reports the typed code to Main through its window title (no navigation), so the
  code never reaches a renderer, a log or another process. The second factor is never asked without the operating
  system's own authentication first, and never replaces it. Background acceptance mode never authenticates, so it
  never reaches this step.
- **Verification.** **Check it now** shows the same window and reports whether the code was accepted; the lock is
  unchanged. A code spent here counts as used.
- **Recovery.** A backup code works once and is removed. **New backup codes** (needs a valid code) replaces all of
  them. If both the authenticator and the codes are lost: quit Orvlet and turn the app lock off by s …

## App UI refresh (October 2026 comparator refresh, batch J2) — 1. Presentation mode (row 1903)

Source: specs/app-ui-refresh-2026-10.md § 1. Presentation mode (row 1903)

- Settings → Appearance → **Presentation mode** (`appearancePreferences.presentationMode`, `off` by
  default, `on`). Command palette entry and the same setting apply at once (root attribute
  `data-presentation-mode="on"`), and are stored with the other appearance preferences.
- While on, the interface hides three kinds of identity detail: **email addresses** (any
  `name@host` text and every configured mail account address), **organization names** (the agent
  provisioning organization and any organization the surface passes in) and the **home-folder path**
  (the host's home directory is shown as `~`; a path outside the home directory keeps only its last
  two segments after `…/`). `redactIdentityText` in `packages/ui/src/lib/presentationMode.ts` is the
  only redaction rule; surfaces call `usePresentationRedactor()`.
- Surfaces that know a value call the redactor directly: the workspace context path in the task
  header, mail account rows and trusted contacts in Settings, and the agent provisioning
  organization (organization names are only known to the surface that shows them).
- As a safety net, `PresentationRedactionLayer` (one per window) runs while the mode is on and hides
  email addresses and this host's home-folder path in **any displayed text** of the window
  (`startPresentationRedaction`): text nodes only; typed values (inputs, text areas, editable
  regions, the terminal and the code editor), scripts and styles are never touched. Text drawn
  later or rewritt …

## App UI refresh (October 2026 comparator refresh, batch J2) — 2. Prose width cap (row 1907)

Source: specs/app-ui-refresh-2026-10.md § 2. Prose width cap (row 1907)

- Settings → Appearance → **Prose width** (`appearancePreferences.proseWidth`): **Full** (default,
  the previous behaviour) or **Readable** (about 72 characters). Readable limits paragraphs, lists,
  headings and block quotes of the conversation to `56ch` (about 72 characters of proportional text); tables, code blocks and images keep the
  full conversation width. The root attribute is `data-prose-width="readable"`; the rule lives in
  `appearance-preferences.css` under `.conversation-content-width`.
- It is independent of **Transcript width**, which sizes the whole column.

## App UI refresh (October 2026 comparator refresh, batch J2) — 3. Default terminal location (row 1862)

Source: specs/app-ui-refresh-2026-10.md § 3. Default terminal location (row 1862)

- Settings → Appearance → **Terminal location** (`appearancePreferences.defaultTerminalLocation`):
  **Bottom panel** (default) or **Right panel**. `resolveTerminalOpenTarget` in
  `packages/ui/src/lib/terminalLocation.ts` is the only rule.
- The terminal shortcut (`toggleTerminal`) toggles the bottom panel when the location is bottom and
  opens a terminal tab in the right panel (the side pane) when it is right.
- Environment actions and other "open a terminal here" requests (`handleOpenTerminalAt`) open in the
  bottom panel only when the bottom panel can serve them: the request has no handoff and its
  directory is the workspace root (the bottom panel is bound to the workspace root). Every other
  request opens a right-panel tab, so no request is dropped or run in the wrong directory.

## App UI refresh (October 2026 comparator refresh, batch J2) — 5. Per-task color tag (row 1899)

Source: specs/app-ui-refresh-2026-10.md § 5. Per-task color tag (row 1899)

- A task can be given one of the existing group colors from the task menu (**Color tag**) or with
  `/color <name>` in the composer (`/color` with no name or `/color none` clears it). The tag is a
  presentation preference in local storage (`orvlet-sidebar-task-decorations`, key `taskColors`),
  keyed by task entity key like task icons.
- A colored task shows a dot next to its name in the sidebar row and tints the composer bar's top
  edge while the task is open. `resolveTaskColorTint` in `taskDecorations.ts` maps a color to its
  CSS variable.

## App UI refresh (October 2026 comparator refresh, batch J2) — 11. Team onboarding guide (row 1853)

Source: specs/app-ui-refresh-2026-10.md § 11. Team onboarding guide (row 1853)

- Settings → Share my setup → **Team onboarding guide**: **Write guide** asks the Host
  (`ISetupShareService.buildOnboardingGuide`) for a Markdown ramp-up guide built from the project's
  own setup: conventions (bullet lines and opening sentences of `AGENTS.md`), the commands and tools
  used most (the local insights analysis of the project's saved tasks, aggregates only), skills,
  saved workflows, MCP server names, hook events and permission-rule counts. It is deterministic
  (no model), local, and every text passes the shared secret redaction.
- The guide is shown in an editable box with what it was written from and how many secret-like
  values were removed. **Save as Markdown…** asks for a folder and writes
  `onboarding-<project>.md` through `writeOnboardingGuide`, which re-applies redaction, adds `.md`,
  refuses relative paths and never overwrites an existing file. Nothing is written before that.
- Remote projects are not offered (their history lives on their host), as for Insights.

## App UI refresh (October 2026 comparator refresh, batch J2) — 12. Notification sound per event (row 1843)

Source: specs/app-ui-refresh-2026-10.md § 12. Notification sound per event (row 1843)

- Settings → General → Notifications: each of the four events (Task finished, Approval needed,
  Question, Error) has a **sound choice** next to its level and sound switch: **Default sound**,
  **Classic sound**, **No sound**, a **System sound** (macOS: the files of `/System/Library/Sounds`)
  or an **Imported sound**, and **Import an audio file…** to add one. A **Play** button previews the
  choice. The choices are stored as `notificationPreferences.soundChoices`; a value that is not valid
  reads as Default and never resets the other settings.
- A choice is `default`, `classic`, `none`, `system:<Name>` or `file:<id>.<ext>`
  (`@orvlet/shared/notification-sounds`). **None** silences the event's sound but still shows its
  notification (`resolveAttentionDelivery` returns `sound: false`).
- Main plays the choice when the notification is shown (`playNotificationSound`): Default and
  Classic are sent to the window (`PlatformChannels.TaskNotificationSound` with the sound name; the
  preload relays `{ channel, sound }`; anything but `classic` plays Default). A system sound or an
  imported file plays with macOS's `afplay` (`/usr/bin/afplay <file>`, stopped after 15 seconds);
  when it cannot (another platform, a file that is gone) the window plays Default instead.
- Imported files: `PlatformChannels.NotificationSoundOp` (`list`, `import`, `remove`, `preview`,
  validated by `notificationSoundRequestSchema`). **Import** takes the path the user picked with the
  file picker and cop …

## Apple data connectors (macOS) — Goal

Source: specs/apple-connectors.md § Goal

On macOS the agent can work with the user's Calendar, Reminders, Contacts, Notes, Mail, Messages,
Maps, Music and Shortcuts through a local MCP server that ships with Orvlet: read events, reminders,
contacts, notes, mail and chats, and create a reminder, an event or a note, open a mail draft, send an
iMessage, control playback or run a shortcut. Each connector is off until the user turns it on in
**Settings → Connectors**, and every access needs the matching macOS permission, which only the
user's click in Settings requests. Writes follow the approval settings like every MCP tool (an
"Always allow" the user chose still applies); sending an iMessage asks every time. Data leaves the
Mac in these cases: inside the model request to the provider the user selected, and through the four
tools that reach the network through macOS (`maps_search` sends the search to Apple Maps,
`messages_send` sends an iMessage, `shortcuts_run` runs whatever the shortcut does, `music_control`
may start streaming), which Work offline refuses. There is no vendor service, no network listener
and no telemetry.

## Apple data connectors (macOS) — Processes and ownership

Source: specs/apple-connectors.md § Processes and ownership

- **Main** owns native permission work. It resolves the helper path (packaged:
  `Contents/Resources/apple-data/orvlet-apple-data`; development:
  `packages/desktop/resources/apple-data/orvlet-apple-data`), hands that path to each window's Host
  in `ORVLET_APPLE_DATA_HELPER_PATH`, and serves `getAppleConnectorsStatus`,
  `requestAppleConnectorAccess(kind)` and `openAppleConnectorPrivacySettings(kind)` to the renderer.
- **Local Host** reads `AppSettings.appleConnectorsEnabled` when a session's runtime preferences are
  resolved and, when at least one connector is on, the platform is macOS, the workspace is local and
  the helper exists and is executable, returns `appleData: { connectors, helperPath }`.
- **Agent runtime** adds one built-in stdio MCP server named `apple_data` with
  `command = helperPath`, `args = ["mcp", "--connectors", "<ids>"]`. It is merged after user and
  plugin servers, so a user entry with the same name cannot replace it. Turning a connector on or off
  applies to sessions created or resumed afterwards.
- The **MCP server never asks for permission.** A tool whose connector is not authorized returns an
  MCP tool error naming the manual step ("Calendar access has not been granted to Orvlet. Open
  Settings → Connectors and choose Request access."). Only the user's **Request access** click in
  Settings runs `request <kind>`, which shows the macOS prompt.

## Apple data connectors (macOS) — App connectors: permissions and safety

Source: specs/apple-connectors.md § App connectors: permissions and safety

- **Mail without an account (row 328).** Every Mail script (`mail_search`, `mail_read`,
  `mail_create_draft`) first checks `count of accounts` inside Mail and, when it is 0, stops with
  AppleScript error 9328 before any message is read or any outgoing message is made. The helper
  maps that error to the tool error "Mail has no account set up, so Orvlet cannot search, read or
  draft mail. Add an account in Mail → Settings → Accounts, then try again. Nothing was created."
  An Automation refusal raised while the script runs (AppleScript error -1743) maps to the same
  Request access / System Settings message as the `ask: false` pre-check. Other script errors keep
  Mail's own message. Verified without the user's Mail: the protocol tests drive the mapping with a
  fake source and run the real `NSAppleScript` error path on a script that targets no app, and the
  osacompile check compiles each guarded Mail script.

- App content in script output (note titles, subjects, senders, track names) has the two separator
  characters (ASCII 30 and 31) replaced with spaces inside the script (`clean`), so content cannot
  forge fields or records.
- `shortcuts run` gets its options first and the name last after `--`.
- Every user value in AppleScript is an escaped string literal (`appleScriptString`: backslash and
  quote escaped, newline/return/tab escaped, other control characters dropped); the scripts never
  contain `do shell script` and the mail script never contains `send`.
- A tool call never shows a permission prompt: before an Automation tool runs, the helper starts the
  app hidden if needed and reads the permission without asking; a missing permission returns the
  manual step ("Open Settings → Connectors in Orvlet and choose Request access next to Notes").
- Reading Messages needs Full Disk Access, which also lets all of Orvlet read every other file on
  this Mac and cannot be scoped to one connector. Orvlet never asks for it; Settings says what it
  means and opens its pane, and the user decides.

## Apple data connectors (macOS) — Knowledge search (Mac sources)

Source: specs/apple-connectors.md § Knowledge search (Mac sources)

The Local Host's knowledge service can also read Notes, Mail and Calendar for knowledge search when
the user enrolls them in Settings → Knowledge (`specs/knowledge-mac-sources.md`). It starts the same
helper with one connector (`mcp --connectors notes`) through `createAppleDataMcpClient`
(`packages/services/src/apple-connectors/appleDataMcpClient.ts`, shared with Mail automation
triggers), calls only `notes_search`/`notes_read`, `mail_search`/`mail_read` and
`calendar_list_events`, and only while that connector is on; it never requests a permission.

## Apple data connectors (macOS) — Settings

Source: specs/apple-connectors.md § Settings

`AppSettings.appleConnectorsEnabled` (list of `calendar`, `reminders`, `contacts`, `notes`, `mail`,
`messages`, `maps`, `music`, `shortcuts`; default empty;
unknown stored ids are ignored and kept). **Settings → Connectors** (desktop only, group Agent
capabilities) shows each connector with its switch, its live permission state (re-checked on focus
and every 3 seconds while open), **Request access** (only when not yet determined),
**Open System Settings**, and the tools it adds. When a configured provider's base URL is not on this
Mac or the local network, the section warns that calendar, reminder and contact details returned by
tools are sent to that cloud provider.

## Apple Foundation Models streaming

Source: specs/apple-foundation-models-streaming.md § Apple Foundation Models streaming

The bridge is the single owner of repetition guarding for Apple Foundation Models (the adapter does not duplicate `StreamQualityGuard` on Apple streams or abort compaction boundary streams mid-flight). For `apple-private-cloud-compute`, the bridge checks `com.apple.developer.private-cloud-compute` via `SecTaskCopyValueForEntitlement`, reports `"entitled"` in `/v1/models` and `/health`, and rejects unentitled chat requests before opening an SSE stream with HTTP 403 `private_cloud_compute_entitlement_required` rather than failing mid-stream with an opaque `LanguageModelError -1`. Each chat and token-count request owns an exclusive `ToolCallRecorder` instance so overlapping requests never touch shared tool-call state. For on-device non-image, non-schema requests (`ORVLET_FM_SESSION_CACHE` unset or non-zero), the bridge may check out a warm `LanguageModelSession` matching `(modelId, instructions, toolFingerprint)` from a small bounded MRU pool (`WarmSessionPool`) and check it back in only after a clean completion or clean `ToolCallCaptured` stop while `!session.isResponding` — never after disconnect, cancellation, deadline timeout, repetition stop, or error. Checking out removes the entry from the pool for the duration of the request so overlapping requests stay strictly isolated. When reusing a warm session, the bridge preserves its original `.instructions` entry (retaining tool definitions) if transcript synchronization is needed, and reports per-request token deltas (`current  …

## Apple Silicon Hardware Acceleration & Flagship M5 Max 128 GB Profile — Goal and Ownership

Source: specs/apple-silicon-hardware-acceleration-m5max.md § Goal and Ownership

- **Single authority per runtime:**
  - Native engine (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/AppleSiliconHardwareProfile.swift`): pure value-type profile resolution (`AppleSiliconHardwareProfile.parse(...)`) paired with live read-only host detection (`AppleSiliconHardwareProfile.detectCurrent()`). No mutable state or duplicate admission ledger is created; `EngineGovernor` remains the single memory admission owner (`specs/orvlet-engine.md`).
  - File-to-GPU buffer loader (`packages/desktop/native/orvlet-engine/Sources/OrvletEngine/EngineMetalFastPaths.swift`): `EngineGPUBufferFileLoader` consults `AppleSiliconHardwareProfile.defaultPreferMetalIO` when `ORVLET_ENGINE_METAL_IO` is unset while preserving explicit `"0"` and `"1"` overrides.
  - Shared TypeScript mirror (`packages/shared/src/apple-silicon-hardware-profile.ts`): pure `domain`-layer deterministic parity (`resolveAppleSiliconHardwareProfile`, `buildOrvletEngineHardwareEnv`) with zero Node, filesystem, or process I/O.
  - `/doctor` hardware adapter (`packages/shared/src/doctor-hardware.ts`): enriches macOS hardware facts with `chipGeneration`, `appleSiliconTier`, `hardwareAccelerationSummary`, and `hardwareProfile` while preserving all existing exports and `DoctorHardwareFacts` fields (`specs/context-and-doctor.md`).

## Apple Silicon Hardware Acceleration & Flagship M5 Max 128 GB Profile — Verification

Source: specs/apple-silicon-hardware-acceleration-m5max.md § Verification

- Pure-CPU Swift unit tests (`AppleSiliconHardwareProfileTests.swift`, zero GPU buffer allocations or shader dispatches): `M1 16 GB`, `M2 Pro 32 GB`, `M3 Max 64 GB`, `M4 Max 128 GB`, **flagship `M5 Max 128 GB`**, `M5 Ultra 256 GB`, `M6 Max 192 GB` (`mNext(6)`), `ORVLET_ENGINE_METAL_IO` unset/`0`/`1` semantics, FM #56 QMV draft caps, FM #101 frozen-Q4 `shared_expert` guard, and `detectCurrent()`.
- Pure-CPU TypeScript parity tests (`packages/shared/test/appleSiliconHardwareProfile.test.ts` and `tests/doctor-runtime-hardware.test.ts`): cross-language parity on every tier, environment synthesis, and `/doctor` macOS hardware enrichment.

## Approval controls

Source: specs/approval-controls.md § Approval controls

Settings that tighten when Orvlet asks, without turning approvals off. They extend the permission
flow of `specs/tool-approvals.md` and live with the command sandbox policy of a project or the
default policy (`~/.orvlet/cli/command-sandbox.json`, `specs/command-sandbox.md`), so only the user
sets them: a repository cannot. Settings → Command sandbox shows them under each policy
(`CommandSandboxApprovalControlsRows`). A task's permission profile (`specs/permission-profiles.md`)
never changes them; "Apply to project" keeps them.

## Approval controls — Rules on input fields

Source: specs/approval-controls.md § Rules on input fields

- **Matching** (`core/src/permission/parameter-rules.ts`): the pattern is a field rule for a call
  when it reads `<name>:<value>` with `<name>` a field present in the call's input. The field's
  value (a string, number or boolean) is compared with the wildcard pattern, case-sensitive; any
  other value or a missing field does not match. Field rules work for allow, ask and deny alike, for
  every tool (MCP tools included), before the tool's own rule matching; a reason on the rule is
  reported as for other rules.
- **Existing colon forms are unchanged.** `Bash(npm:*)` is still a command prefix and
  `WebFetch(domain:example.com)` a host, because `npm` and `domain` are not input fields of those
  tools. `Bash(command:git push*)` is a field rule on the raw command text (it does not look into
  wrappers like the Bash rule policy does).
- **Validation.** Settings → Command sandbox → Permission rules saves through
  `permissions/rules/update`, which refuses a `field:value` pattern for a built-in tool whose input
  schema has no such field: "Agent has no input field “model”. Its fields are: description, prompt, subagent_type, run_in_background." (result `ok: false`, reason `invalid`; the page shows the message and saves nothing). Tools
  with their own colon forms (Bash, RemoteExec, TerminalStart, TerminalWrite, WebFetch and the
  internal rule keys) and tools whose schema the agent does not know (MCP tools) are not checked.

## Approval controls — Read-only MCP tools without asking

Source: specs/approval-controls.md § Read-only MCP tools without asking

An MCP server's configuration may set `autoApproveReadOnly: true` (Settings → MCP → the server →
**Run read-only tools without asking**; `packages/shared/src/mcp-server-limits.ts`):

## Approval reviewer — Auto-review of agent actions

Source: specs/approval-reviewer.md § Auto-review of agent actions

Ownership and order: Settings → existing system-service validation/atomic file → agent settings
reader → separate runtime review → the registered interaction owner → existing broker →
permission result/event → desktop live and mobile replay projections. The registry owns denial
counts and pause state. The runtime owns model/context selection; UI holds only settings drafts.
There is no second approval queue or permission authority.

## Approval reviewer — Settings

Source: specs/approval-reviewer.md § Settings

- **Settings → Models → Default models** has a role **Approval reviewer**. Unset, the reviewer uses
  the task's chat model. Any configured model can be chosen, including a model served on this Mac
  or the local network. The role is stored as `modelRoleDefaults.approvalReviewer` in the personal
  provider configuration, like the other roles, and is resolved when the task's session starts.
- Below the role list, **Approval reviewer** offers:
  - **Mode**: `Off` (default), `Suggest` (the reviewer's recommendation is shown in the prompt; the
    user still decides) and `Auto-approve low risk` (the reviewer may approve requests it rates low
    risk; every other request waits for the user), plus `Auto-review` (eligible requests may be
    approved or refused, as specified above).
  - **Time limit**: how long the reviewer may take, 20 seconds by default, between 5 and 120
    seconds.
  - **Review instructions** (optional, at most 2,000 characters): the user's own guidance for the
    reviewer, for example "Treat anything under migrations/ as high risk" or "Running pnpm test is
    fine". Saved with **Save instructions**; an empty field removes them.
  - **One-minute environment setup (row 1701)**: when an auto mode (`auto_low_risk` or `auto_review`)
    is on and no environment notes exist for the active workspace identity (`workspaceIdentity?.trim() || workspacePath || "default"`),
    a dismissible banner ("Give the approval reviewer a quick summary of this workspace so auto m …

## Approval reviewer — Auto mode rules (row 1819, extends row 25)

Source: specs/approval-reviewer.md § Auto mode rules (row 1819, extends row 25)

Settings → Command sandbox → **Auto mode** (a tab next to **Permission rules**) shows the rules the
reviewer follows in Auto-review and Auto-approve, next to their defaults, and lets the user edit
them. Stored as `rules` in `~/.orvlet/cli/approval-reviewer.json`
(`approvalReviewerRulesSchema`, `packages/shared/src/approval-reviewer-rules.ts`); a list that is
present replaces the default for that list, an absent list means the default, and **Reset to
defaults** removes the list (**Reset all** removes `rules`). Each list holds at most 32 rules of 300
characters.

## Approval reviewer — What the reviewer sees

Source: specs/approval-reviewer.md § What the reviewer sees

- The tool name, its input with secrets redacted (values of keys that look like tokens, passwords,
  keys or authorization headers, `Bearer` tokens, `sk-…`/`ghp_…`/`xox…`/`AKIA…` style keys,
  URL credentials and long high-entropy strings), and the permission service's risk level.
- Every text the reviewer receives (tool input strings, goal, last message, recent subjects and the
  user's instructions) also goes through the shared secret detector
  (`@orvlet/shared/secret-text-redaction`: unquoted YAML `key: value`, `.env` `KEY=value` and JSON
  `"key": "value"` secrets, token shapes, credentials in URLs, home-folder paths) inside
  `redactReviewerString` / `redactReviewerText`. The advisor brief, the review loops and `/review`
  patches use the same function.
- The task's goal (if one is set) and the last user message, each truncated to 2,000 characters.
- The workspace path.
- Up to five recent approval outcomes of the same task (tool, short subject, who decided and the
  decision; the whole subject is checked first and a subject that the secret redaction would change
  is replaced as a whole by "a command containing a secret" — never shown in part; a subject longer
  than 160 characters is then replaced as a whole by "a long command" rather than shortened, and the
  Local Host checks the whole subject before it keeps it. The tool-call review and the advisor brief
  use the same rule for shell text: the advisor shows Bash and TerminalStart commands and
  TerminalWrite input  …

## Approval reviewer — Shell policy (adversary mode)

Source: specs/approval-reviewer.md § Shell policy (adversary mode)

- **Policy file**: `~/.orvlet/cli/reviewer-policy.md` on the machine where the agent runs, plain text,
  at most 8,000 characters (`APPROVAL_REVIEWER_POLICY_MAX_CHARS`). Only the user-level file counts:
  a repository cannot supply, extend or replace the policy. Example: "Never run database migrations.
  Never delete files under data/. Do not start servers on public interfaces."
- **Scope of the check**: the policy gates shell calls only (`Bash`, `TerminalStart`, `TerminalWrite`).
  File tools such as `Read` are governed by the file permission rules, not by this policy, so a
  policy about file names does not stop a model that reads the file with `Read`.
- **Switch**: `shellPolicy: "off" | "review"` in `approval-reviewer.json` (optional, default `off`;
  older files without the key keep working). It is independent of the approval reviewer mode: the
  shell policy can be on while approval requests are not reviewed. It applies only while the policy
  file has text; with the switch on and an empty or missing policy nothing is reviewed and Settings
  says "Write a policy first".
- **Settings → Models → Approval reviewer → Shell policy**: the switch "Review shell commands against
  my policy" and a multi-line field for the policy with **Save policy**. The Host writes both files
  atomically through `ISystemService.setApprovalReviewerSettings` (`shellPolicy`, `policyText`); a
  change applies to the next command without a restart (the agent re-reads both files, keyed by
  modificat …

## Approval reviewer — Guided setup (row 2475)

Source: specs/approval-reviewer.md § Guided setup (row 2475)

Settings → Models → Approval reviewer has **Set up Auto-review…**, a dialog of three steps. 1 **Reviewer model**: a list of the configured models (or "Same as the chat model"); **Use this model** saves it as the Approval reviewer role default (`setRoleDefault("approvalReviewer", …)`, with the model's reasoning level), and the dialog reopens on the saved choice. 2 **What Auto-review will and will not do**: it approves a complete low-risk request once and refuses a clear conflict with the task or review policy with a reason; it does not decide what it is unsure about, Full access, leaving the sandbox, secrets, network access, destructive Git, changes outside the workspace or installs (those ask you), it never widens a sandbox, grants credentials or installs plugins, and it pauses for a task after three refusals; **I understand** continues. 3 **Turn on**: **Turn on Auto-review** saves the mode `auto_review` through the section's own save (the time limit is kept). Cancelling at any step leaves the mode as it was (a model chosen at step 1 stays saved as the role default). `ApprovalReviewerSetupGuide.tsx`.

**Set up auto mode…** (command palette; also **Guided setup…** above the Mode row in Settings → Models → Approval
reviewer) opens one dialog that walks through the three decisions before anything changes
(`settings/AutoModeSetupDialog.tsx`, open state `lib/autoModeSetupStore.ts`):

1. **Mode**: Auto-review (the default choice), Auto-approve low risk or Suggest, each with its one-line
   description; the current mode is preselected when auto mode is already on.
2. **Reviewer model**: the same picker as Settings → Models → Default models → Approval reviewer
   (`RoleDefaultRow`, "Same as the chat model" or any configured model); choosing a model saves the role default
   at once, like in Settings.
3. **What it will and will not approve**: one sentence for the chosen mode, then the list of requests that always ask
   the user (Full access or leaving the sandbox, secrets and network it cannot see the end of, destructive Git,
   changes outside the workspace, installs and unreadable shell commands, anything it is unsure about).

## Window capture — Setting

Source: specs/appshots.md § Setting

- **Settings → Computer Use → Window capture**: a switch (`AppSettings.appshotEnabled`, default `false`)
  and, while it is on, a shortcut recorder (`AppSettings.appshotShortcut`, default
  `CmdOrCtrl+Shift+2`, shown as ⇧⌘2). It uses the same recorder, validation and conflict
  checks as Quick Entry (`specs/desktop-windows.md` §3): system combinations, Orvlet's own
  shortcuts and the Quick Entry shortcut are refused, and Main reports when another app owns the
  combination ("in use").
- The setting is independent of **Computer Use** being on: window capture never gives the agent any
  capability. It is macOS only; elsewhere the rows are not shown.
- Main registers the global shortcut only while the switch is on (and not while any shortcut is
  being recorded), and unregisters the previous accelerator before registering a new one.

## Window capture — Capture

Source: specs/appshots.md § Capture

- **Main owns it** (`packages/desktop/src/main/appshots/`): the shortcut, the permission check, the
  capture through the Computer Use helper (`specs/computer-use.md`, `frontmostWindow` and
  `screenshot` with `windowId`) and delivery to a window. There is no new capture path and no
  Electron `desktopCapturer`, which would show the system prompt.
- **Permission status only.** Main reads the Screen Recording state with
  `systemPreferences.getMediaAccessStatus("screen")`, which never prompts. The helper's capture
  also checks `CGPreflightScreenCaptureAccess` first and fails with
  `screen_recording_permission_missing` instead of prompting. Window capture never requests the
  permission. When it is missing the window shows: "Window capture needs the Screen Recording permission.
  Grant it to Orvlet in System Settings → Privacy & Security → Screen & System Audio Recording,
  then restart Orvlet.", with a button that opens that settings page.
- **Which window.** The frontmost app is `NSWorkspace.frontmostApplication`; its window is the
  first normal-layer window of that app in the window server's front-to-back order that is on
  screen and at least 40×40 points. When Orvlet itself is frontmost, nothing is captured and the
  message says to switch to the app first. The same apps Computer Use refuses (password managers,
  Keychain Access, the login window) are never captured (`app_forbidden`).
- **Delivery.** The image goes to the main window that window-level commands go to (th …

## Window capture — Include app text (row 3151)

Source: specs/appshots.md § Include app text (row 3151)

With **Settings → Computer Use → Window capture → Include app text** (`AppSettings.appshotIncludeAppText`,
default `false`) a capture also attaches the front window's accessibility text: after the screenshot
Main asks the helper for `getAppState {app: pid, screenshot: false}` and formats the element tree as
indented `- role "title" value/description` lines, capped at 20 000 characters. The text rides to the
renderer on the same delivery (`appText`) and lands in the draft as a prompt context shown by an
inspectable chip: the chip's icon opens the text, and a sent message carries it to the provider
alongside the image.

## Judged assistant scoreboard (row 2730)

Source: specs/assistant-scoreboard.md § Judged assistant scoreboard (row 2730)

Wired in Settings → Evaluations: `scoreboardFromJudgments` builds the per-case scoreboard of a judged run and the judge reports hard failures that cap its score (specs/post-run-model-scorers.md, "Hard failures and the scoreboard").

## Best-of-N attempts — Compare

Source: specs/attempts.md § Compare

For a set with checks (`/boost`), the result also carries `ranking` and the columns are ordered by
it: passing attempts first, the smallest checked change first (`specs/multi-agent-commands.md`,
"/boost", "Check ranking"). Ranking never applies anything.

## Best-of-N attempts — Boost

Source: specs/attempts.md § Boost

`/boost <task>` (`specs/multi-agent-commands.md`) starts an attempt set with a `boost` section:
the project checks the user confirmed, run by the Host in each completed attempt's worktree inside
the command sandbox, and one reviewer that compares the attempts and recommends one. The set stays
`running` while a check or the review runs; `stopAttemptSet` stops everything of the set and
`reviewAttemptSet` repeats the review. Applying stays the Compare view's **Preview apply…**.

## Attention switcher (row 2045) — Palette

Source: specs/attention-switcher.md § Palette

- Command `openAttentionSwitcher`, default `Cmd+K` / `Ctrl+K`, rebindable in Settings →
  Shortcuts. The full command center (`openCommandCenter`) moves to `Cmd/Ctrl+Shift+P`. The
  command toggles a dialog mounted by `TaskQuickCommands`.
- Listed tasks, for every project this window knows (the task cache of every loaded project and the
  live sessions indexes, so projects without an open tab are included): needs input (a pending
  approval or question), failed, unread result, running (including background work). Quiet, archived
  and completed tasks are not listed. Order inside a project and between projects: needs input, failed,
  unread, running; waiting, failed and unread tasks oldest first, running tasks newest first.
- Grouped by project. A project is identified by `workspaceIdentity?.trim() || workspacePath`; a remote
  task and a local task with the same path and id are different rows. The filter matches title and
  project label. Selecting a row opens the task through the normal selection path.
- Pure logic: `packages/ui/src/lib/attentionSwitcher.ts`; dialog: `app-shell/AttentionSwitcher.tsx`.

## Audio studio (rows 1566, 1568, 1569) — Routes

Source: specs/audio-studio.md § Routes

`<data>/audio-routes/v1/routes.json` (`version: 1`, `python`, `models.{musicgen, melRoformer,
htdemucs, samAudio, deepFilterNet, whisper}`, absolute paths), editable in the interface. A route is
available only when its files exist; Orvlet never downloads weights, installs packages, falls back
to another route or contacts a network service. Helpers run with `HF_HUB_OFFLINE=1`. A model folder that names its text encoder by Hugging Face id (SAM-Audio's
`text_encoder.name`, `t5-base`) makes the route available only when that encoder has a snapshot in
the hub cache (`HF_HUB_CACHE`, `HF_HOME`/hub or `~/.cache/huggingface/hub`, which the helpers receive
when set); otherwise the route says so instead of failing at run time.

## Hardware-backed audit-log signing — Choosing the backend, fallback and refusal

Source: specs/audit-log-secure-enclave-v153.md § Choosing the backend, fallback and refusal

1. **A Secure Enclave key is stored.** It is the active key. Every new entry is signed by it.
2. **No Secure Enclave key is stored and `create` succeeds.** The new key becomes active (see Key
   rotation for an existing software key).
3. **No Secure Enclave key is stored and the helper is unavailable** (not in this installation, not
   macOS, no Secure Enclave, or the helper failed). The Host keeps or creates the software Ed25519
   key. This is never silent: the key answer carries `backend: "software-ed25519"` and a
   `notice` naming the reason, `audit/list` and `audit/verify` return `signingBackend` and
   `signingNotice`, and Settings → Audit log shows "Software key (not hardware-backed): <reason>".
   The next Host start tries the Secure Enclave again.
4. **A Secure Enclave key is stored but signing fails** (the helper is missing or fails, the Enclave
   refuses the blob). The Host refuses to sign. It never falls back to the software key and never
   creates a replacement key. The agent writes the entry chained but unsigned (the record is kept),
   logs `audit_log.sign_failed`, and returns `signingNotice` ("Secure Enclave signing is unavailable
   on this host: … New entries are not signed.") until a signature succeeds again. Strict
   verification then fails at that entry, so the gap is visible. The public key stays known, so older
   entries still verify.

## Hardware-backed audit-log signing — Key rotation

Source: specs/audit-log-secure-enclave-v153.md § Key rotation

`orvlet audit verify --public-key` may be given several times, oldest key first (Settings → Audit
log → Copy public key copies the active key; Export includes the retired ones).

## Audit log — Reading it

Source: specs/audit-log.md § Reading it

- Agent methods `audit/list` (newest first, at most 1,000, filters: tool, kind, outcome, since,
  paging by `beforeSeq`) and `audit/verify` (with the Host's key); both also return the key id and
  public key (`packages/shared/src/audit-log.ts`). `IOrvletAgentService.listAuditLog` /
  `verifyAuditLog` route by workspace like other workspace methods, so a remote workspace answers
  with the remote host's log.
- **Settings → Audit log** (`auditLog`, `packages/ui/src/settings/AuditLogSection.tsx`): one panel
  per machine in the window, "This Mac" (through any local project) and "Remote: <host>" for each
  remote connection (by remote session id; two machines are never merged because a path matches).
  A shared filter (tool, project or task text; outcome), **Refresh**, **Verify** with the result
  ("Verified: N entries, all signed with key … Matches this host's record of entry M.", a note when
  the host has no record yet, or the first failure with the number of problems in all; a log
  without a key is never called verified, `auditVerifyMessage`), followed by a list of the later
  problems ("Entry N: …", `auditVerifyLaterProblems`),
  **Copy public key**, and **Export shown entries** (JSON with each host's key id and public key).
- `orvlet audit list [--limit N] [--json]` and `orvlet audit verify [--public-key <base64>]` read this
  machine's store without a Host; with the public key copied from Settings, every entry must be
  signed with it. Verify exits 0 when it verifies with …

## Audit log — Insights activity log and coverage gaps (row 2589)

Source: specs/audit-log.md § Insights activity log and coverage gaps (row 2589)

Settings → Insights shows the same log under **Activity log** (the report and the log are on one
page; a remote project shows the log of the machines open in the window). Under each host's table it
lists the **coverage gaps** (`auditCoverageGaps`, `packages/shared/src/audit-log-coverage.ts`):

## Automatic commits after agent turns — Settings

Source: specs/auto-commit.md § Settings

Settings → Git → **Automatic commits** for the active project
(`packages/ui/src/settings/GitAutoCommitSection.tsx`): **Commit after each successful agent turn**
(off by default) and **Check before committing** (optional, one line, at most 500 characters), plus
the last 20 outcomes (Committed, Check failed, Skipped, Failed) with time, commit and message.

## Automatic commits after agent turns — Turn boundaries

Source: specs/auto-commit.md § Turn boundaries

- The task index syncer fires `onSessionTurnStarted` when a session becomes `running` after being
  new, a draft or finished (`isTurnStartTransition`), and the existing terminal event when the turn
  ends. The desktop Local Host (not a desktop-attached remote Host) connects both to the engine
  (`packages/services/src/git/autoCommitService.ts`).
- **Turn start.** When the project has automatic commits on, the Host records the project folder's
  files as a Git tree built in a temporary index (tracked and untracked files, `.gitignore`
  respected); the user's index, files and refs are untouched.
- **Recording before the agent can act.** When this Host submits an input that may start a turn,
  the agent service asks the engine first (`beforeTurnInput`) and waits for the recording at most
  5 seconds; the later turn-start observation keeps that record (for up to 2 minutes). Covered
  inputs: `sendPrompt`; v4 `sendText` and `sendDesignImplementation` (not repair-owned);
  `createSession` with `firstInput`; `createSelectionSideSession` with `firstInput`.
  - A turn's start record is replaced **only when a turn actually starts**. The engine knows which
    sessions are in a turn (a turn it saw start and not yet end, or an input it recorded and not yet
    settled). For a session in a turn, an input is steering, queued or an answer and records
    nothing; the running turn keeps its record and all its edits are committed with it. Inputs
    that carry a question answer (`asyncQuestio …

## Automatic commits after agent turns — Worktree tasks

Source: specs/auto-commit.md § Worktree tasks

Settings → Git → Worktrees → **Finish worktree tasks with a draft pull request** (`gitWorkflow.
finishWorktreeTasksWithDraftPullRequest`, off by default; a remote Host reads its own setting). When
it is on, a task whose workspace is an Orvlet-managed worktree (`listWorktrees` reports the current
entry as managed, with metadata and a branch; the task need not be on screen) does not stop and wait
after a successful turn:

The outcome records `published: { pushed, remote?, pullRequest?: { number, url, created }, message }`
and Settings → Git lists it under the commit. A failed push or pull request leaves the commit local
and says why ("Could not push …", "… the draft pull request was not opened: …"); nothing is retried,
merged, force-pushed or deleted. Skipped, failed or unchanged turns publish nothing. Workspaces that
are not managed worktrees, and remote workspace identities, are never published by this setting.

## Automatic commits after agent turns — Plan steps

Source: specs/auto-commit.md § Plan steps

Settings -> Git -> Automatic commits -> **Commit after each finished plan step**
(`settings.commitPlanSteps`, off by default, per local project, kept by the Host like the other
settings). It is independent of **Commit after each successful agent turn** and works with it.
The behaviour is written from the problem statement (a commit per finished todo step that provably
owns its change); no code or prompt of another product is used.

## Automatic commits after agent turns — Validation checklist

Source: specs/auto-commit.md § Validation checklist

Besides the single check, a project can list up to four named validation items that must all pass
before an automatic commit is made (for example `schema: node scripts/check-schema.mjs`, `lint:
pnpm lint`, `tests: pnpm test`). Settings → Git → Automatic commits shows the checklist with **Add
item** (a name of 1–20 lower-case letters, digits and `-`, starting with a letter, unique, and a
one-line command with the check command's limits) and **Remove**. The single check is reported as
`check`, so while it is set no checklist item may be named `check`.

## Format after edits — Setting

Source: specs/auto-format.md § Setting

- **Format files after the agent edits them** is off by default and set per project. It is stored
  in the user-level file `~/.orvlet/cli/auto-format.json` on the machine where the agent runs (for
  a remote workspace, the remote host):
  `{ "version": 1, "projects": { "<project identity>": { "enabled": true } } }`. The format is
  defined once, with runtime validation, in `packages/shared/src/auto-format.ts`.
- The same file carries the second per-project flag `securityGuidance` of
  `specs/live-security-guidance.md`: `{ "enabled": true, "securityGuidance": true }`, either may be
  absent, and a project with neither flag on is removed. Changing one flag keeps the other.
- The project key is the project identity `workspaceIdentity?.trim() || workspacePath`. A path
  alone never matches a remote identity; a worktree task has its own identity.
- A repository cannot turn it on: formatters and their configuration files (`prettier.config.js`,
  `biome.json` plugins) run project code, so the choice is the user's, outside the repository.
- The Host reads and writes the file through `ISystemService.getAutoFormatSettings` /
  `setAutoFormatSettings` (workspace-scoped, so a remote workspace writes the remote host's file).
  Writes are atomic (temporary file + rename). An invalid file is reported in Settings and treated
  as "off"; it is never overwritten silently.
- The agent re-reads the file asynchronously (keyed by modification time and size) before each
  formatting decision, so a  …

## Automatic context expansion

Source: specs/automatic-context-expansion-row601.md § Automatic context expansion

Capacity notices alone carry an explicit user-message anchor in `ContextReloaded`. The runtime
persists them before publication as versioned `runtime/context_capacity_notice` session entries,
using the original event ID as the idempotency key and retaining the original turn, trace and
timestamp. This reuses the existing SQLite entry table; no SQL migration or provider message is
created. Other `ContextReloaded` replies, including `/reload`, remain live-only. A write failure
propagates instead of publishing an apparently durable notice.

## Automation triggers — Trigger kinds

Source: specs/automation-triggers.md § Trigger kinds

| Kind | Configuration | Fires when |
| --- | --- | --- |
| `github-checks-failed` | none | the current branch's open PR in the automation's project has a failing-check signature `fail:<number>:<sorted failing names>:<start times of the failing checks>` different from the last one observed (a re-run that fails again is a new signature) |
| `review-submitted` | none | the highest submitted review id on that PR is greater than the last one observed |
| `file-changed` | `glob` (relative to the project root, `*`, `**`, `?`; default `**/*`), `debounceSeconds` (1–600, default 5) | a changed path matches the glob, is not ignored, and no further change arrived for `debounceSeconds` |
| `comment-command` | `forge` (`github` or `gitlab`), `pollSeconds` (30–3600, default 120), `allowedAuthors` (logins, at most 20; empty means only the account the CLI is signed in as) | a new comment on an issue or pull/merge request of the project's repository contains a line `/orvlet <instruction>` or `@orvlet <instruction>` and its author is allowed (see "Tasks from comments") |
| `pull-request-opened` | `pollSeconds` (30–3600, default 120), `includeUpdates` (default off), `includeDrafts` (default off) | a pull request of the project's GitHub repository is opened, or (with `includeUpdates`) an open one gets a new head commit (see "Pull request reviews") |
| `script-watcher` | `script` (an executable file relative to the project folder), `intervalSeconds` (30–86400, default 300) | the script exits with …

- **Baseline.** The first observation after an event trigger is enabled (when no signature is
  stored yet) records the current signature without firing, so an automation never fires for a
  state that existed before it was watching. The last observed signature is stored in
  `automations.event_state` and survives a restart: a state already observed does not fire again,
  while a change that happened while Orvlet was closed (a new failing-check signature or a newer
  review) fires once at the first observation after the scheduler starts. Resuming a paused
  automation clears the stored signature, so its first observation after resuming is a new
  baseline. `file-changed` has no stored signature: it sees only changes made while it is
  watching.
- **Ignored paths** for `file-changed`: any path segment `.git`, `node_modules`, `.orvlet`, `dist`,
  `build`, `out`, `.next`, `.nuxt`, `.turbo`, `.cache`, `target`, `coverage`, `__pycache__`,
  `.venv`, `.DS_Store`.
- **No self-trigger.** Changes observed while the automation's own run is claimed or running
  (`running = 1`), and for `debounceSeconds` after the scheduler first observes that it settled (on
  the next change or the next 20-second tick), are dropped, so a run that edits files does not start
  itself again.
- **GitHub polling** uses **Check GitHub every** from Settings → Automations
  (`specs/pull-request-watch.md`, default 60 s) and runs only while at least one enabled automation
  has a GitHub trigger. It uses GitHub CL …

## Automation triggers — Tasks from comments

Source: specs/automation-triggers.md § Tasks from comments

An opt-in way to ask Orvlet for work from GitHub or GitLab: a comment such as
`/orvlet add a test for the parser` on an issue or pull request of a project the user has open in
Orvlet starts a task in that project. Orvlet runs no server, receives no webhook and posts nothing.

- **Opt-in.** Only an enabled automation with the **When someone comments /orvlet or @orvlet** trigger polls,
  only for its own local project, and only while Orvlet runs. Turning the automation off stops the
  polling; there is no global switch that polls every repository.
- **Polling** uses the user's own CLI with an argument array (no shell). GitHub CLI:
  `gh api --hostname <host> -X GET repos/<owner>/<repo>/issues/comments -f since=<cursor time>
  -f sort=created -f direction=asc -f per_page=100` (issue and pull request conversation comments),
  with the environment of `specs/github.md` (`GH_PROMPT_DISABLED=1`, no update check). GitLab CLI:
  `glab api --hostname <host> "projects/<url-encoded path>/events?action=commented&sort=asc&per_page=100&after=<cursor date minus one day>"`
  with `GLAB_NO_PROMPT=1`, `NO_PROMPT=1`, `GLAB_CHECK_UPDATE=false` and `NO_COLOR=1`. The
  repository comes from the project's `origin` remote (https, ssh or scp-style; GitLab paths may
  have nested groups). The signed-in account is read once per poll (`gh api --hostname <host>
  user`, `glab api --hostname <host> user`). The interval is the trigger's own **Check every**
  (`pollSeconds`). Without the CLI, or when it is not signed in, the automation shows "Comment
  triggers need GitHub CLI (gh) signed in for this host." (or "… GitLab CLI (glab) …") as its last
  error and does not fire.
- **The command.** A comment is picked up when one of its lines, outside fenced code blocks and
  quoted lin …

The instruction cannot leave its block: the `<` of anything in it that reads as `comment` or
  `/comment` (any case, spaces allowed) becomes `[`, and harness tags (`system-reminder` and the
  like) are neutralized as in web content (`neutralizeUntrustedWebText`). Brackets are replaced,
  never removed, so taking out one tag can never assemble another.

## Automation triggers — Local webhook

Source: specs/automation-triggers.md § Local webhook

- **Token.** In the editor, **Create token** makes a random token (`orvwh_` and 43 base64url
  characters from `crypto.getRandomValues`) in the renderer, shows it once, and saves only its
  SHA-256 (`tokenHash`). **Rotate token** makes a new one; the old one stops working when the
  automation is saved. The hash is never sent to the agent (`agentVisibleAutomationEventTrigger`).
- **Endpoint.** `POST http://127.0.0.1:<port>/automations/<automationId>/run` with
  `Authorization: Bearer <token>` and a body of plain text or JSON `{ "text": "…" }` (at most
  16 KiB; the first 4,000 characters are used). The port is **Local webhook port** in Settings →
  Automations (1024–65535, default 47811).
- **Exposure.** The scheduler process listens only on `127.0.0.1`, and only while at least one
  enabled automation uses the webhook trigger; the listener closes when none does. There is no
  option to listen on other interfaces.
- **Checks, in order:** the `Host` header must be `127.0.0.1:<port>` or `localhost:<port>` (DNS
  rebinding) and a request with an `Origin` header is refused (browser pages), both `403`; an
  unknown path is `404`; a method other than POST is `405`; after 10 failed token checks in a
  minute every request is answered `429` until the minute ends; an unknown automation and a wrong
  or missing token get the same `401`; the token is compared as SHA-256 with a constant-time
  comparison; a body over 16 KiB is `413`; an unreadable JSON body is `400`.
- **Result.** `202 { …

## Automation triggers — Interface

Source: specs/automation-triggers.md § Interface

- The automation editor has a **Trigger** choice above the schedule: **On a schedule** (default),
  **When CI checks fail**, **When a review is submitted**, **When files change**, **When someone
  comments /orvlet or @orvlet** (with **Forge**, **Check every** in seconds, **Allowed authors** as
  comma-separated logins where empty means only you, and for a saved automation the **Picked up**
  list), **When a pull request is opened** (with **Check every**, the two switches, the review
  prompt button and **Picked up**), **When a watcher script reports** (with **Watcher script**,
  **Run every** and **History**) and **When the local webhook is called** (with the token buttons,
  the address and **History**). Choosing an event
  hides the schedule controls; **When files change** shows **Files** (glob) and **Wait for quiet**
  (seconds). Saving validates the glob and range.
- Cards and the detail view describe the trigger instead of a schedule ("When CI checks fail",
  "When files change: src/**/*.ts"). The run history labels event runs with their trigger.
- Settings → Automations is visible again. It shows the **Pull requests and triggers** settings and
  **Open Automations**; the automation list itself stays in the Automations view.

## Background activity profile (ledger row 3175) — Power and refresh behavior

Source: specs/background-activity.md § Power and refresh behavior

- `packages/shared/src/background-activity.ts` resolves profile + power state to the interval of each check or
  a pause (`resolveBackgroundActivity`). A running agent turn or other user-started foreground work is never paused
  or throttled by background policy.
- Power, thermal, and memory pressure signals stay local on this Mac (nothing is uploaded):
  - **Electron (`packages/desktop/src/main/idleTaskSignals.ts`)**: Main tracks `lock-screen`/`unlock-screen`, reads
    `pmset -g` once a minute for Low Power Mode, exposes `IdleTaskSignals` via `getIdleTaskSignals`, and provides
    event-driven background throttle evaluation (`evaluateBackgroundPowerThrottle`, `createIdleTaskPowerThrottleMonitor`)
    covering thermal state (`fair` -> 2x backoff; `serious` -> pause + 3x backoff; `critical` -> pause + 4x backoff),
    Low Power Mode (pause + 3x backoff), battery (`on-battery`, 2x backoff), CPU speed limit, and memory pressure
    (`warning` -> 2x backoff; `critical` -> pause + 4x backoff).
  - **Native macOS shell and UI (`packages/ui/src/hooks/useBackgroundActivity.ts`)**: `useBackgroundActivity` subscribes
    to `platform.onMemoryPressure` (`"warning" | "critical"`, decaying back to `"normal"` after a bounded quiet window)
    and samples `platform.getSystemTelemetry` (`thermalState`, `isLowPowerModeEnabled`) when available, falling back
    cleanly to `platform.getIdleTaskSignals` (and combining both when both exist). `isLowPowerModeEnabled` feeds the
    profile's Low Po …

## App background image with contrast-safe opacity (row 2433)

Source: specs/background-image-opacity.md § App background image with contrast-safe opacity (row 2433)

Status: implemented in the desktop app and proven by a real Electron run (2026-11-02). The user
chooses a local image in Settings → Appearance → Background image, sets its opacity, and the choice
persists locally.

## Local secret vault: Bitwarden CLI unlock and named retrieval (row 3241) — Unlock (memory only)

Source: specs/bitwarden-vault-row3241.md § Unlock (memory only)

- The user unlocks their own CLI in a terminal (`bw unlock --raw`) and pastes the returned session
  into Settings → Secrets → Bitwarden vault. Orvlet never runs `bw login`, `bw unlock`, `bw sync`,
  never asks for the master password and never handles a master password or API key.
- `unlock(session)` validates the session shape (1–4096 printable characters, no whitespace or
  control characters), runs one bounded `bw status` with `BW_SESSION` in the child environment and
  keeps the session **only in Host memory** when the CLI reports `unlocked`. `bw status` is the
  CLI's local check; a session that has gone stale since then fails closed at the first retrieval,
  which drops it. The session is never written to a file, settings, the credential store, logs,
  events, errors or the model context.
- The session expires after 30 minutes without a successful use (sliding). `lock()` clears the
  session, the value cache and in-flight lookups. Quitting the Host clears them. Turning the vault
  off is the same as Lock.
- A locked, expired, revoked or refused session fails closed: retrieval becomes unset, the owner
  drops the session and the UI says "Locked". There is no retry, no auto-login, no prompt from
  inside a tool call and no fallback to another provider.

## Hardware buddy (Bluetooth LE maker devices) — Behavior

Source: specs/ble-hardware-buddy.md § Behavior

- **Settings → General → Hardware buddy** (macOS desktop): a switch (off by default,
  `bleBuddyEnabled`), **Scan** (10 seconds, only for devices advertising the Orvlet Buddy service),
  the devices found with **Connect**, and **Disconnect**. The chosen device id is saved
  (`bleBuddyDeviceId`) and reconnected at the next start while the switch is on.
- **Permission:** the helper creates its CoreBluetooth central manager only when it starts, which is
  only after the switch is on and the user presses Scan (or a device was chosen before). That first
  start is when macOS asks for Bluetooth (`NSBluetoothAlwaysUsageDescription`). If access is refused,
  Settings names System Settings → Privacy & Security → Bluetooth.
- **Status:** Main sends the combined state of every main window (the same summary as the companion
  pet, `specs/companion-pet-overlay.md`; windows report it while the pet or the buddy is on) to the
  connected device whenever it changes, and once on connect.
- **Connection readiness:** a device is reported as connected only after the Orvlet Buddy service
  exposes a writable Status characteristic (`write` or `write without response`) and a Button
  characteristic supporting notifications or indications, and CoreBluetooth confirms that button
  notifications are active. If a characteristic is missing or unsupported, or enabling button
  notifications fails, Main receives an error and the helper disconnects; Settings must not claim a
  usable connection. Writes with …

## Blind Model Arena Pairwise Evaluation

Source: specs/blind-model-arena.md § Blind Model Arena Pairwise Evaluation

Superseded by `specs/model-comparisons.md`, which specifies the implemented feature: side-by-side comparisons with synchronized input and per-model histories, the blind arena with votes and reveal after the vote, and the local leaderboard with Elo ratings (Settings → Compare models).

## Blinded Local Pairwise Response Evaluation

Source: specs/blinded-pairwise-evaluation.md § Blinded Local Pairwise Response Evaluation

Superseded by `specs/model-comparisons.md`, which specifies the implemented feature: side-by-side comparisons with synchronized input and per-model histories, the blind arena with votes and reveal after the vote, and the local leaderboard with Elo ratings (Settings → Compare models).

## Train local models on the blueprint (row 2969)

Source: specs/blueprint-training.md § Train local models on the blueprint (row 2969)

Training goes through Orvlet as any fine-tune does: Settings → Model library → Train (`specs/train-training-modes-row1555.md`),
with the user's own Python and mlx-lm, on a local model; nothing leaves the Mac.

## Local MCP server discovery (Bonjour / DNS-SD)

Source: specs/bonjour-mcp-discovery.md § Local MCP server discovery (Bonjour / DNS-SD)

Settings → MCP → **Add from** → **Find on this network** lists MCP servers that announce themselves with
Bonjour (mDNS/DNS-SD) on this Mac or the local network. Discovery only lists: it never connects
to, trusts, saves or starts a discovered server. The user picks one, reviews a prefilled new-server
form, and presses Save like for any server they add by hand.

## Local MCP server discovery (Bonjour / DNS-SD) — What is browsed

Source: specs/bonjour-mcp-discovery.md § What is browsed

- Service types `_mcp._tcp` (streamable HTTP, the default) and `_mcp-sse._tcp` (legacy SSE) in
  the `local.` domain. There is no registered IANA type for MCP; these names are Orvlet's
  convention and are documented here so a server author can announce with, for example,
  `dns-sd -R "My tools" _mcp._tcp local. 8931 path=/mcp`.
- TXT keys that are read: `path` (URL path, default `/mcp` for `_mcp._tcp` and `/sse` for
  `_mcp-sse._tcp`; must start with `/`, at most 512 characters), `scheme` (`http` or `https`,
  default `http`), `name` (a display name, at most 100 characters). Every other key is shown as
  data and ignored. TXT values are untrusted text: they are length-limited, control characters are
  removed, and nothing in them is run, opened or fetched.

## Bot channel for WeChat and Feishu (row 1620) — Status (2026-10-20)

Source: specs/bot-channel.md § Status (2026-10-20)

**Design decision (2026-10-20, second slice).** In the app, WeChat and Feishu are
ordinary messaging channels (`specs/messaging-channels.md`, "WeChat and Feishu", "Model and mode
from a chat"): connectors in `packages/desktop/src/main/messagingChannels/` (`wechatConnector.ts`,
`feishuConnector.ts`) built on this spec's clients, Main ownership, the window relay, sealed tokens,
the allowlist with pairing (the WeChat QR scanner is allowed by the login itself), persistence in
`messaging-channels.json`, and the Settings page. The router and bind codes in
`packages/services/src/bot-channel/` stay as the tested protocol layer; the app uses the
messaging channels' allowlist, pairing code and router instead. `/model` and `/mode` exist in
the app only inside the owner's on-Mac allowlist (ask or plan, never Full access).
`messaging-channels.json`, and the Settings page. The router, bind codes and reply granularity in
`packages/services/src/bot-channel/` stay as the tested protocol layer and are not wired into the
app: approvals use the messaging channels' `/approve` text, Feishu answers stream into one patched
card, and WeChat uses the no-edit mode. `/model` and `/mode` exist in the app only inside the
owner's on-Mac allowlist (ask or plan, never Full access).

**Third slice (2026-10-20, row 1620 closeout).** Carried into the app
(`specs/messaging-channels.md`, "WeChat and Feishu"): Feishu group admission on a bot @-mention
(open_id match, `@_all` refused) and topic replies in the thread (`reply_in_thread: true`); the
separate Feishu decision card (Approve once / Deny, Deny only when the approval needs the Mac,
bound to the task, interaction, chat and sender, presses over the long connection, patched to
"Decision recorded"); the collapsed tool-summary panel in the streamed card; and the WeChat
`getupdates` cursor persisted across restarts; and per-channel reply granularity (`stream`,
`progress`, `final`, Settings → Replies); and a per-channel workspace scope (the default project
plus the projects ticked under Projects a chat may choose, `/project` inside it, anything else
refused as `workspace-not-allowed`). Still not wired: a per-binding (per-sender) workspace scope
(every allowed sender of a channel shares its scope), and Feishu bind codes (the app pairs with
the messaging-channels pairing code).

**Closeout slice (2026-10-20, third slice).** Carried into the app as messaging-channel behavior
(`specs/messaging-channels.md`, "WeChat and Feishu", "Project scope from a chat", "Replies"):
Feishu group and topic admission with the bot's own @-mention (open_id match, `@_all` refused,
topic replies with `reply_in_thread: true`); the separate Feishu decision card (Approve once /
Deny, Deny only for approvals that need the Mac, presses over the long connection bound to the
task, the interaction, the card and the sender, patched to "Decision recorded"); the collapsed
`collapsible_panel` tool summary in the streamed Feishu card; per-channel reply granularity
(`final`, `progress`, `stream`); a per-channel workspace scope with `/project` and
`workspace-not-allowed` refusals; and the WeChat `getupdates` cursor persisted across restarts.
The app's equivalent of a Feishu bind code is the messaging-channel pairing code (10 minutes,
five wrong codes end the session, single use).

## Bot channel for WeChat and Feishu (row 1620) — Router (`botChannelRouter.ts`) and transports (`botChannelTransports.ts`)

Source: specs/bot-channel.md § Router (`botChannelRouter.ts`) and transports (`botChannelTransports.ts`)

- One router per configured bot (`botAccountSchema`: id, platform, label, enabled, reply
  granularity `final | progress | stream`, workspaces, allowed models, `credentialRef` naming the
  sealed-store entry; no secret). A disabled bot ignores everything and replies nothing.
- Binding: WeChat binds the QR scanner (`bindOwner`); Feishu binds a sender who types
  `/bind <code>` with a six-digit, single-use code the owner issued on the Mac
  (`issueBindCode`, 10-minute expiry, five wrong codes lock the bot until a new code is issued).
  A binding's workspaces are always a subset of the bot's. `unbind` revokes at the next message
  and drops that sender's pending decisions.
- Commands: `/help`, `/status`, `/new <task>`, `/project [name]`, `/model [name]`, `/mode
  ask|plan`, `/approve <code>`, `/deny <code>`; any other text starts a task in the current
  project. Unknown, unpaired, revoked, expired, stale or group-without-mention messages are
  refused before any task work.
- Approvals: the session port receives a bound answer only when the code, task and interaction
  match a pending decision of the same sender; a high-risk approve from chat is refused.
- `BotSessionPort` (`startTask`, `status`, `answerApproval`) and `taskEvent` are the seam to the
  Host's task flow; wiring them through Main to the window relay is not built yet.

## Bot channel for WeChat and Feishu (row 1620) — Owner run steps (real accounts; not run by Orvlet's tests)

Source: specs/bot-channel.md § Owner run steps (real accounts; not run by Orvlet's tests)

1. In the developer console create a self-built app, enable the bot, add the permissions to read
   and send messages (`im:message`, `im:message:send_as_bot`) and subscribe to
   `im.message.receive_v1` and `card.action.trigger` with "receive events through a long
   connection". Publish the version.
2. Connect with `createFeishuClient({ fetch, appId, appSecret })` and `openFeishuConnection`; issue a
   code on the Mac and send `/bind <code>` to the bot in a direct chat.
3. Send a task, watch one card update in place with a collapsed tool panel, answer a decision
   card, then repeat in a group (@-mention the bot; without a mention nothing happens) and in a
   topic group (the reply must land in the thread).
4. Record the observed card rendering, rate limits on PATCH, and any field difference.

## Bot channel for WeChat and Feishu (row 1620) — Residuals

Source: specs/bot-channel.md § Residuals

1. Done in the second slice (messaging channels): Main ownership, the window relay, sealed tokens,
   persistence of channels and allowed senders, and the Settings surface (add, QR login, pairing,
   enable/disable, default project, allowed models, plan mode, remove). Done in the closeout
   slice: Feishu group and topic admission, card-button decisions, the tool panel, per-channel
   reply granularity, the workspace scope and the WeChat cursor across restarts (see Status).
   Not built: Feishu's "create an agent app by QR code" onboarding; the owner pastes the App ID and
   App Secret of a self-built app.
   enable/disable, default project, allowed models, plan mode, remove). Done in the third slice:
   Feishu group and topic admission, card-button decisions, the collapsed tool panel, the
   WeChat cursor across restarts, per-channel reply granularity and a per-channel workspace
   scope (`/project`). Not carried over: a per-binding (per-sender) workspace scope.
2. Owner-run live acceptance with real accounts (steps above). No real account is used by tests.
   With the Settings surface, step 1 of each platform is: Settings → Messaging channels → Add a
   channel (WeChat, then Log in with WeChat; Feishu, with the App ID and App Secret).

## Browser credential fill (row 1376) — Saved passwords (2026-10-18)

Source: specs/browser-credential-fill-v153-row1376.md § Saved passwords (2026-10-18)

- **Source.** `SavedPasswordSource` (`browserView/browserSavedPasswords.ts`) is resolved once at
  start-up: the native helper `orvlet-browser-passwords` (`packages/desktop/native/browser-passwords/
  main.swift`, built by `prepare:browser-passwords`, shipped in `Resources/browser-passwords`)
  reads `kSecClassInternetPassword` items with protocol HTTPS for the exact server and port of the
  request's origin. `accounts` returns account names only, with an `LAContext` that does not allow
  interaction (never a prompt); `password` returns one account's password, and macOS may ask the
  user to allow Orvlet to use that keychain item (the operating system's own approval). Items the
  Passwords app keeps in iCloud Keychain belong to Apple's access group and are not readable by
  other apps; those still use the paste path. Without the helper (not built, or not macOS) there
  is no source and the prompt is unchanged. An unpackaged build honors
  `ORVLET_BROWSER_PASSWORDS_TEST_STORE=<absolute JSON file>` (`{ "<https origin>": [{ account,
  password }] }`) instead, so acceptance runs use synthetic credentials and never touch the
  user's keychain; the packaged app ignores it.
- **Per-origin grant.** `BrowserPasswordGrants` keeps `{ origin, account, grantedAt, lastUsedAt? }`
  in `{userData}/browser-password-grants.json` (mode 0600, at most 200, no secret). A grant names one
  account on one exact HTTPS origin. The first use of an account on an origin needs the user's
  explicit **Allo …

## Browser memory (opt-in, per site) — Settings (Settings → Browser → Browser memory)

Source: specs/browser-memory.md § Settings (Settings → Browser → Browser memory)

- `browserMemoryEnabled` (off by default), `browserMemorySites` (origins, at most 200; an entry is
  normalized to `https://host[:port]`), `browserMemoryRetentionDays` (1–90, default 30).
- **Per-site visibility.** Each site has a switch. A site whose switch is on is remembered and
  visible to the agent; switching it off stops remembering it and hides its pages from the agent at
  once, while its pages stay listed (shown with the switch off) until deleted. Sites with remembered
  pages are listed even when hidden.
- **Deletion.** Delete one page, **Delete site pages**, **Delete all**. Settings → Browser **Clear
  all browsing data** also deletes every remembered page (with the cache, cookies, task profiles and
  download history). Deleting never changes the switches.

## Browser pane and computer-use refresh (October 2026 comparator refresh) — Address bar history and search fallback (row 1800, extends row 973)

Source: specs/browser-pane-refresh-2026-10.md § Address bar history and search fallback (row 1800, extends row 973)

- **History.** The built-in browser keeps its own browsing history (`browser-history.json` in the
  user data folder, atomic write, at most 2,000 pages, 50 visit times per page). A page is recorded
  once it has finished loading in a **user-controlled** tab (the human browser surface). Agent tabs,
  per-task profiles and temporary sessions never record. Only `http:` and `https:` pages are kept;
  the stored URL has no user name, password or fragment and its credential-like query values are
  `[redacted]` (the same `redactDownloadUrl` rules as the download history). The title is added when
  it arrives and truncated to 200 characters.
- **Suggestions.** Typing in the address bar suggests up to six pages from that history: pages whose
  address starts with the typed text first, then pages with a title word that starts with it, then other
  matches; ties go to frequent, then recent pages (`suggestBrowserHistory`). Arrow keys move, Enter
  opens the highlighted page, Esc closes the list. Nothing is suggested for empty text or in an agent
  tab, and no suggestion is fetched from the network.
- **Search fallback.** Text typed in the address bar that is not an address runs a web search instead
  of showing "Only http, https, file, about, and data URLs are supported" (`resolveAddressBarInput`).
  An address is text with a recognised allowed scheme, `localhost`, a host with a port, or a host
  containing a dot and no whitespace. Everything else (`how to cook rice`, `cats`) opens
  `ht …

## Browser pane and computer-use refresh (October 2026 comparator refresh) — Auto-verify changes (row 1820, extends row 10)

Source: specs/browser-pane-refresh-2026-10.md § Auto-verify changes (row 1820, extends row 10)

- Auto-verify is **on by default**. It is turned off for a project by `auto_verify = false` in
  `.orvlet/environment.toml`, or by the **Auto-verify changes** checkbox in the browser pane menu (or the
  Settings → Environments switch), which stores `autoVerify` in the project's record. The file wins: when
  it says `false` the menu item is disabled and says why.
- With it on and a dev server running at a known URL, the agent's workspace instructions say: after
  changing files that affect the UI, open the URL with Browser Use, **take a screenshot** of the running
  preview, check the page for errors (console messages and failed requests) and confirm that the change
  works **before finishing the response**, and report what was seen. Normal tool approvals apply and
  page content is untrusted. The setting never grants Browser Use or changes the permission mode.
- State: `ProjectEnvironmentState.autoVerify` (effective value) and `autoVerifySource`
  (`default`, `user`, `file`). Behavior change from before: the setting used to be off by default;
  `specs/project-environments.md` is updated.
- Verification: `packages/services/test/projectEnvironments.test.ts` and `workspaceInstructions.test.ts`
  (default on, hint text, user off, file off wins) and the menu test above.

## Browser pane and computer-use refresh (October 2026 comparator refresh) — Contextual prompt suggestions for the current web page (row 1906, extends row 1074)

Source: specs/browser-pane-refresh-2026-10.md § Contextual prompt suggestions for the current web page (row 1906, extends row 1074)

- While the browser pane (selected and visible, not a temporary session) shows a page, the empty
  composer's suggestion chips lead with up to three prompts for that kind of page, plus a one-line tip:
  a local dev server, a video watch page, a GitHub pull request or issue, a documentation page, a local
  PDF, video or HTML file, or any other page (`webPagePromptSuggestions`). Only the scheme, host, path
  shape and title are read, in memory (`browserPageContext`, cleared when the pane hides or navigates);
  the query, fragment and page content are not. Choosing a chip only puts its text in the composer; it is
  never sent for the user. Setting `promptSuggestions.webPages` (Settings → Agent behavior → Prompt
  suggestions), default on.
- Not built: suggestions inside the Chrome extension (needs the user's own browser; see row 1818).
- Verification: `packages/ui/test/browserPaneRefreshRows.test.ts`.

## Browser pane and computer-use refresh (October 2026 comparator refresh) — Activity timeline (row 1829, extends row 76)

Source: specs/browser-pane-refresh-2026-10.md § Activity timeline (row 1829, extends row 76)

- **Opt-in and scope.** Off by default (`activity-timeline.json` in the user data folder, mode 0600,
  atomic write). **Settings → Computer Use → Activity timeline** turns it on and lists the **apps** (names
  or bundle ids) and **websites** (hosts, subdomains included) the user includes. Nothing is recorded for
  an app or site that is not in a list, while the switch is off, or while paused. Password managers,
  Keychain Access and the other apps Computer Use never touches are never recorded, nor is Orvlet itself.
- **Interaction events.** `app-focus`: the app in front, sampled every 5 seconds on macOS only while
  recording with at least one app included, never while the screen is locked (the helper's window list; no
  permission is needed, nothing is captured). The 5-second sampler timer (`activityTimelineSampler.ts`) is
  armed only while recording is enabled with at least one included app, at least one Orvlet window is open, the
  screen is unlocked, and the system is not suspended; otherwise zero timers run, re-arming automatically when
  policy, open windows, lock state, or `powerMonitor` suspend/resume changes. Consecutive samples of the same app within 2 minutes extend
  one stretch (app, window title, first and last time). `site-visit`: a page finished loading in the user's
  own built-in browser tab (the same report that feeds the address-bar history, so agent tabs and
  temporary sessions never count) on an included site: host, address without query or fragment, t …

## Sign in with a password manager (row 2596) — Behavior

Source: specs/browser-password-manager-signin.md § Behavior

- **Off by default.** Settings → Browser → Saved passwords has **Sign in with 1Password**, enabled only when the
  `op` command-line tool is installed (`/opt/homebrew/bin/op`, `/usr/local/bin/op` or `/usr/bin/op`). The choice is
  stored in `{userData}/browser-password-managers.json` (`{ version: 1, enabled: [...] }`, mode 0600, no secret).
- **Offer.** When the agent asks to fill a password field (`tab.requestCredentialFill`), the masked prompt lists the
  manager's logins whose saved URL has exactly the page's origin (same scheme, host and port), labelled
  `<username> · 1Password`, next to the Keychain accounts. No login for another site is offered.
- **The manager's own approval.** Choosing an account makes Main run `op item get <id> --fields label=password
  --reveal`. 1Password shows its approval prompt in its app; if the user declines, or the vault is locked, `op`
  exits non-zero and nothing is filled ("denied"). Orvlet adds no approval of its own for that step, and the
  per-site grant and the rest of the saved-password rules (grant per origin and account, revalidation, the
  observation guard) still apply.
- **No secret leaks.** The CLI runs with `PATH` and `HOME` only: no `OP_*` variable is forwarded, so a service
  account token in the user's environment cannot skip the manager's approval. Its output is parsed and discarded,
  never logged. The password exists only inside `fillFromSaved` on its way to the credential fill's submit: it is
  not returned to a rendere …

## Browser Use — Built in and on by default

Source: specs/browser-use.md § Built in and on by default

- The `browser-use` plugin (`apps/orvlet-cli/packages/browser-use-plugin`) and its `node-repl-host`
  runtime are bundled seed units in `official-plugin-definitions.ts` with `defaultEnabled: true`.
  A clean profile has Browser Use available with no extra setup. "Official" in identifiers such as
  `browser-use@orvlet-plugins-official` only names the bundled local marketplace; it is not a
  service or entitlement check.
- Seeded plugin caches are validated by content hash, so an updated skill or document replaces the
  cached copy without a version bump.
- Settings → Browser Use has one switch, stored as the plugin's enabled state. When it is on, new
  tasks get the `control-browser` and `web-gui-tester` skills, the `node_repl` MCP server and the
  `BrowserControlPort`. When it is off, none of these are registered. The switch applies to new tasks.
- The desktop host provides the in-app browser backend (`iab`, `packages/desktop/src/main/browserView`).
  The CLI provides the headless CDP backend only when it is explicitly started with
  `--browser-use=headless`.

## Browser Use — First-time approvals on outside sites (row 1771, extends rows 769 and 1806)

Source: specs/browser-use.md § First-time approvals on outside sites (row 1771, extends rows 769 and 1806)

- **The first time the agent acts on an outside site** the `js` call's prompt offers **Allow once**,
  **Always allow in this project**, **Allow browser steps on <host> in this task**, **Always allow
  <host>** and **Deny**. **Always allow <host>** sets Browse to Always allow for that host in the
  user-level browser permissions file (`browser-agent-permissions.json`, above), so it covers the
  host and its subdomains (not its parent domain) and it shows in Settings → Browser → Agent browser
  permissions, where **Remove exception** revokes it. The host is the origin the core computed for
  the request (`browserSiteOrigin`); the answer cannot supply it, and without it the choice is a
  single approval. The option is offered only for a cell the analyzer proves browser-only on one
  origin whose address the user gave (an address the model built itself asks with Allow once and
  Deny only, `specs/url-provenance-admission.md`). The current task also gets the per-task grant and
  its runtime restriction to the origin.
- **Always allowed sites and local development servers need no approval.** A browser-only cell on an
  Always allowed site runs without a prompt in Ask before changes and Edit automatically, and a
  model-built path on it needs no address provenance. The same holds for local development servers
  (`localhost`, `*.localhost`, `127.x.x.x`, `::1`) unless the user set that host to Requires approval
  or Block, or Browse defaults to Block (`browseNeedsNoApproval`).
- **Pr …

## Browser Use — Browser subagent and /browser

Source: specs/browser-use.md § Browser subagent and /browser

A subagent may use the browser only when its profile names the browser tool explicitly
(`tools` includes `mcp__node_repl__js` or `js`). The bundled `browser-use` plugin ships such a
profile, `browser` (`agents/browser.md`: tools `mcp__node_repl__js` and the `control-browser` /
`web-gui-tester` skills, nothing else), and the `/browser <task>` command
(`commands/browser.md`), which asks the main agent to hand the task to the `browser` subagent with
the `Agent` tool and report its answer. A subagent with `tools: ["*"]` (general-purpose) or
without the browser tool is refused as before ("Browser is not available in subagent").

Verification: `apps/orvlet-cli/packages/bootstrap/test/browser-subagent.test.ts` covers the
delegation lifecycle, the broker accepting a delegated child and refusing an undelegated one,
commands sent as the parent's session and turn, origins recorded for the parent, the site-grant
marker kept per calling session, no site option for subagent asks, the tab-origin context of a
child's permission check, and the bundled profile and command (the profile parses with exactly the
browser tool and skills, and `/browser` names the `browser` subagent).

## Browser Use — Browser profiles (per task)

Source: specs/browser-use.md § Browser profiles (per task)

- Agent-driven tabs use a separate Electron partition per task by default:
  `persist:orvlet-browser-task-<taskId>` (task ids outside `[A-Za-z0-9_-]{1,100}` are replaced by a
  hash). Cookies, sign-ins, local storage and cache of one task are invisible to other tasks and to
  the user's own browser tabs.
- The user's manual browser tabs (and user tabs an agent claims) keep the shared profile
  `persist:orvlet-embedded-browser`. Browser profile import (Chrome/Chromium, Safari, Firefox) and
  "Clear all browser data" act on the shared profile; "Clear all" also clears every per-task profile
  and every supervised tab recovery record ("Attention supervision (row 1531)").
- Settings → Browser Use → **Use shared profile in this project** (per project, keyed by
  `workspaceIdentity?.trim() || workspacePath`) makes new agent tabs of that project use the shared
  profile, so tasks can reuse the user's sign-ins. It is off by default and applies to tabs opened
  afterwards. The list is stored in `embeddedBrowserSharedProfileProjects`; the settings page
  writes it through the settings service and syncs the patch to Main (`syncAppSettings`), which
  reads it at startup and keeps the copy it uses for decisions.
- `browser.user.openTabs()` exposes discoverable user tabs only to the exact window, workspace,
  remote session and task that owns them. `browser.user.claimTab(info)` rechecks that same scope in
  Main, transfers the tab to that browser session, and returns only after its webview  …

## Browser Use — Your Chrome (opt-in)

Source: specs/browser-use.md § Your Chrome (opt-in)

Settings → Browser Use → **Use my Chrome** lets the agent drive a Chrome the user runs, attached
over the Chrome DevTools Protocol. It is off by default; turning it off disconnects.

- **Launch Chrome for Orvlet** starts the installed Google Chrome (or Chromium) with
  `--remote-debugging-port=<free loopback port>`, `--user-data-dir=<Electron user data>/chrome-for-orvlet`,
  `--no-first-run` and `--no-default-browser-check`, then connects. That dedicated profile is never
  the user's everyday profile; sign-ins made there stay there.
- **Connect to a running Chrome** attaches to `127.0.0.1:<port>` that the user started themselves.
  The settings show the exact command, including a dedicated `--user-data-dir`. Because that Chrome
  may be the user's everyday profile, connecting always opens a confirmation that says the agent
  can act as the user on every signed-in site in that Chrome, subject to approvals, and that Orvlet
  never reads passwords. (Chrome 136 and later refuse remote debugging for the default profile
  folder, so the command always names a separate folder.) Only loopback addresses are accepted.
- While connected, a visible indicator ("Agent can use your Chrome", with **Disconnect**) is shown
  in the app's title area of every window and in Settings. Disconnecting closes the CDP connection
  and never closes Chrome or the user's tabs; a Chrome started by the launch button keeps running
  until the user quits it.
- Main owns the connection (`packages/desktop/src/main/realChrome/`). While connected, backend
  discovery (`agent.browsers.list()`) reports a second backend: type `cdp`, name "Your Chrome",
  metadata `{ provider: "orvlet-desktop-chr …

## Browser Use — Source desktop acceptance gate (row 70)

Source: specs/browser-use.md § Source desktop acceptance gate (row 70)

The original source desktop failed the same cross-page CSS assertion in receipt
`$TMPDIR/orvlet-acp-test-5CS40p/receipt.json`:
`/two` incorrectly inherited `/one`'s green background and `16px 20px` padding. The final run
retains that assertion and observes the second page's original blue and `8px 12px` values.
Earlier bounded receipt `LT1fPo` captured a fixture inspection race against a navigating frame;
the fixture now waits for Main's guest loading state to settle before in-page inspection. Receipt
`1lxnxF` passed the corrected product's isolation assertion but stopped at a hidden inactive-tab
close locator; the final fixture uses the tab's advertised Delete key and verifies destruction.

## Browser Use — Privacy

Source: specs/browser-use.md § Privacy

- New tabs start at `about:blank`. The browser navigates only to URLs that come from the user or
  from agent actions the user approved. Orvlet adds no default home page, search-engine fallback
  or telemetry to the browser. Navigation stays limited to the protocol allowlist in
  `embeddedBrowserNavigationPolicy.ts`.
- Guests are opaque (`webPreferences.transparent = false`, set by Main when the guest attaches):
  a page without a background of its own shows its color scheme's default canvas, as in a normal
  browser, so a JSON or plain-text page in dark mode is light text on a dark canvas, never white on
  the pane's white. Nothing is injected into pages, except the temporary overlay, pins and live CSS
  style element of the user tools above, which exist only while the user uses them.
- A tab's `prefers-color-scheme` can be emulated (light, dark or system) only by an explicit user
  choice in the environment panel's preview controls, through Main's
  `BrowserGuestManager.setColorSchemeFromRenderer` (CDP `Emulation.setEmulatedMedia`). It uses the
  tab's existing guest debugger session, is re-applied when that session or the guest is recreated,
  is not persisted, and is not exposed to the agent (`specs/project-environments.md`).
- Browser data (cookies, cache, site storage) stays in the local Electron session. Settings can
  clear the cache only, or all browser data after confirmation.
- **Browser profile import (row 3215)** performs a one-time copy of sign-in cookies from a …

## Browser Use — Site permissions

Source: specs/browser-use.md § Site permissions

- Built-in browser pages keep the default-deny table of `specs/standalone-desktop.md` ("Renderer
  security"): clipboard write and fullscreen are allowed, everything else is refused.
- Settings → Browser Use → **Site permissions** lets the user set, per site (an `http`/`https`
  origin: scheme, host and port), **Allow** or **Block** for: reading the clipboard
  (`clipboard-read`), writing the clipboard (`clipboard-sanitized-write`), fullscreen
  (`fullscreen`), pointer lock (`pointerLock`), keyboard lock (`keyboardLock`), camera and
  microphone (`media`) and location (`geolocation`). A permission without a setting keeps the
  default. Stored as `AppSettings.browserSitePermissions`
  (`{ "<origin>": { "<permission>": "allow" | "block" } }`, at most 200 sites).
- Site settings apply **only to tabs the user controls**, decided per request by the requesting
  web contents' owner in Main's browser tab registry (`BrowserGuestManager.isUserControlledGuest`),
  not by profile: a tab the user opened that no agent has claimed. Agent tabs never get them,
  whether they run in a per-task profile or in the shared profile (projects with **Use shared
  profile in this project**), and neither does a user tab while an agent has claimed it
  (`claimTab`); it gets them back when the agent releases it. A request from a web contents Main
  does not know as a tab (not yet attached, a service worker, a destroyed guest) gets the default
  table. So a site the user allowed the camera for never gives …

## Browser Use — Download history

Source: specs/browser-use.md § Download history

- Every download that starts in a built-in browser tab (shared profile and per-task profiles) is
  recorded by Main (`browserDownloadHistory.ts`): id, the download URL without user name, password or
  fragment and with the values of credential-like query parameters replaced by `[redacted]`
  (`token`, `access_token`, `sig`, `signature`, `key`, `apikey`, `api_key`, `auth`, `code`,
  `password`, `secret`, `session`, `credential`, and every `X-Amz-*`, `X-Goog-*` and `se`/`sp`/`sv`
  Azure SAS part), file name, save path (once chosen), MIME type, total and received bytes, state
  (`progressing`, `completed`, `cancelled`, `interrupted`), start and end time, and whether it came
  from an agent tab, decided like site settings by the owner of the web contents that started the
  download (`isUserControlledGuest`), falling back to the profile when Electron reports no web
  contents. Redacted query parameters also include `jwt`, `auth_token`, `access-token`, `rlkey`,
  `pwd`, `pass`, `api-key`, `x-api-key`, `access_key`, `sid`, `phpsessid`, `hmac`, `ticket`, `otp`
  and every parameter whose name contains `token`, `secret`, `password`, `signature` or
  `credential`. A `;jsessionid=` path parameter and any path segment shaped like a JWT
  (`eyJ….….…`), a card number or a high-entropy token (`looksLikeSingleUseToken`; canonical UUIDs
  excepted) become `[redacted]` (written as is, not percent-encoded); a last segment that looks
  like a file name with an extension stays unless one of its  …

## Browser Use — Browser management: extensions, saved passwords, WebMCP (row 973)

Source: specs/browser-use.md § Browser management: extensions, saved passwords, WebMCP (row 973)

- **Extensions.** Settings → Browser → **Extensions** → **Load unpacked extension…** asks for a
  folder in Main (`dialog.showOpenDialog`, folders only; the renderer never names a path to load).
  `BrowserExtensions` (`browserView/browserExtensions.ts`) checks its `manifest.json` (at most
  256 KiB, `manifest_version` 2 or 3, a name and a version) and loads it with
  `session.extensions.loadExtension(path, { allowFileAccess: false })` into the shared built-in
  profile (`persist:orvlet-embedded-browser`) only: the user's own tabs and agent tabs of projects
  that share that profile. Per-task and temporary profiles never load extensions. A folder that does
  not load is not saved. `{userData}/browser-extensions.json` keeps `{ path, enabled, addedAt }` (at
  most 20); on start the enabled ones load again. Each entry has an on/off switch (unload/load) and
  **Remove** (unload and forget; the folder is not deleted). There is no store install, update
  check or other network request; Electron supports only part of the Chrome extension API.
  IPC: `orvlet:browser-extensions-list`, `…-add`, `…-set-enabled`, `…-remove`.
- **Saved passwords.** Settings → Browser → **Saved passwords** shows the saved-password source
  and the per-origin grants of the credential fill with **Revoke** and **Revoke all**
  (specs/browser-credential-fill-v153-row1376.md, "Saved passwords"). IPC:
  `orvlet:browser-passwords-state`, `orvlet:browser-passwords-revoke`.
- **WebMCP.** Page tools are discovered an …

## Browser Use — Opening links from conversations

Source: specs/browser-use.md § Opening links from conversations

- ⌘/Ctrl-click and the context menu's **Open in browser** always use the default (system) browser;
  the context menu's **Open** always uses the built-in browser.
- Local development addresses (`localhost`, loopback, private LAN ranges, `.local`) always open in
  the built-in browser, as before.
- Settings → Browser Use → **Open web links in** (`AppSettings.browserLinkRouting`):
  - **Default browser** (`"system"`, the default): other links open in the system browser. This is
    the behavior of earlier builds.
  - **Built-in browser** (`"built-in"`): the first time a link to a new host is clicked, a
    confirmation asks "Open <host> in the built-in browser?" with **Open in built-in browser**,
    **Open in default browser** and a **Remember for <host>** checkbox. Closing the dialog opens
    nothing. With the box checked, the choice is stored in
    `AppSettings.browserLinkRoutingHosts` (`{ "<host>": "built-in" | "system" }`, host is the URL's
    lowercased `host` including a non-default port, at most 500 entries) and later links to that
    host open without asking. Unchecked, the choice applies to this click only.
- The confirmation says why it asks: the built-in browser's manual tabs share one profile with the
  user's own sign-ins, and pages opened there are visible to agents only when the user lets a task
  use the shared profile (see "Browser profiles").
- Settings lists the remembered hosts with their choice and a **Forget** button per host; forgetting
  a host make …

## CalDAV calendar accounts (row 3239) — Settings surface

Source: specs/caldav-calendar-accounts.md § Settings surface

Settings → Connectors → **CalDAV calendars** lists accounts with label, URL, identity, last sync,
calendars, upcoming events and conflicts. **Add account** collects label, URL, user name and
password; saving makes no request. **Sync now** is the only pull action. **Remove** asks first and
deletes the account, its cache and its secret. Event create, edit and delete are explicit buttons;
a conflict shows both copies with **Keep mine** and **Keep server**.

## Canvases (row 2708) — Customizations view

Source: specs/canvases.md § Customizations view

Settings → **Instructions & rules** gains a **Canvases** section for the active project:

## Review changes (inline findings) — Priorities, verdict and revisions

Source: specs/change-review.md § Priorities, verdict and revisions

Findings carry a priority `P0`–`P3` and the answer an optional summary; the verdict (Blocking
issues, Changes requested, Approve with suggestions, No issues found) is computed from the
priorities. `/review [branch|commit|range]` reviews committed history through the same request.
Both are specified in `specs/multi-agent-commands.md` ("/review").

## Review changes (inline findings) — Repository review rules

Source: specs/change-review.md § Repository review rules

A repository can steer its reviews from its instruction files (ledger row 1672). Every review that
runs through `workspace/reviewChanges` (the Review pane, the `/review` dialog, `orvlet review`)
uses them. The scheduled pull-request review (a `pull-request-opened` automation, row 941) is an
ordinary agent task: before each such task the Host's event monitor reads the same rules with the
same trust gate and limits (`createHostReviewRulesLoader`, `packages/services/src/session/
automationReviewRules.ts`) and appends them to the task's trigger context as
`R<n> (<source>): <rule>` lines with the instruction to apply them and name the ids a finding
applies, or one line saying why there are none (untrusted folder, no rules section, unreadable).
The rules are read from the local project's files, never from the pull request, at every review; a
remote project's rules are not read by the local Host (its context gets the "none could be read"
line).

- **Where rules come from.** The workspace's `AGENTS.md` chain, found exactly like the task's
  instructions (`specs/instruction-controls.md`): from the repository root down to the workspace
  folder, `AGENTS.override.md` in place of `AGENTS.md` per folder, links out of the repository not
  followed, at most 100 KiB read per file. Only sections under a heading named **Review rules**,
  **Code review rules** or **Review guidelines** (any level, any case) count; a section ends at the
  next heading of the same or a higher level. Each list item is one rule (indented continuation
  lines join it); a section without list items uses its paragraphs. Code fences are skipped.
- **Limits.** Rules are numbered `R1`, `R2`, … outermost file first. At most 40 rules of at most
  1,000 characters each; a longer rule is left out (never cut) and counted as dropped.
- **Trust.** Rules are read only when the user explicitly trusted the folder (the folder trust
  file, keyed by `workspaceIdentity?.trim() || workspacePath`, plus the workspace path; an
  `untrusted` decision for either wins). An undecided folder, a missing or unreadable trust file,
  or an untrusted folder contributes no rule, and no instruction file is read for rules. The trust
  state is read at every review, so trusting the folder or editing `AGENTS.md` applies to the next
  review without restarting the task.
- **Owner.** The app layer of the workspace's agent process (`loadChangeReviewRules`, bootstrap)
  loads the rules and p …

## Review changes (inline findings) — Findings card

Source: specs/change-review.md § Findings card

When a review is done and has findings that are not dismissed, a card under the review status row
(`packages/ui/src/GitPane/ChangeReviewFindingsCard.tsx`) lists them **grouped by file**, in the
pane's file order and by line within a file: priority, title and lines (or "sent" / "changed").
`/code-review` in a task's composer (a desktop app command; a CLI or custom command of that name
wins) asks the window that shows the task's project (`workspaceIdentity?.trim() || workspacePath`) to
open its Review pane and start **Review changes**, exactly like the command palette; the card follows
when the review is done. It refuses with a toast when no window takes it.

## Explicit links from chat channels to an existing Orvlet task — Ownership and flow

Source: specs/channel-context-link.row1373.md § Ownership and flow

- The user selects a task from the live Agents page list in Messaging Channels Settings and asks Main for a random one-time code. Main owns the short-lived challenge in memory. It contains the selected `taskId`, expiration and a random code; no prompt or task content is copied.
- Main accepts `/link <code>` only from a direct message whose sender has already passed the existing channel allowlist. The code is normalized, compared without logging it, bound to the issuing task and consumed once.
- Main asks a window to validate that the exact task is still open and resolvable using the Agents page entry and its `workspaceIdentity?.trim() || workspacePath`, `remoteSessionId`, and conversation lease. The window returns a bounded success/failure only. Main persists the `(channelId, chatId) → taskId` mapping only after validation succeeds.
- The next ordinary message from that chat uses the existing `task.send` path and therefore continues the same session. The code cannot change task mode, permissions, approvals, project routing or session state.

## Explicit links from chat channels to an existing Orvlet task — Implementation (2026-10-18)

Source: specs/channel-context-link.row1373.md § Implementation (2026-10-18)

Folded into specs/messaging-channels.md ("Continuing one task across channels"). Main:
`AgentContextLinkCodes` (`agentContextLink.row1373.ts`) owned by `MessagingChannelsController`,
the `createContextLink` Settings command (returns `contextLink: { code, expiresAt }`), `/link` in
`parseChatCommand` and `ChannelRouter.joinTask`, and the `task.link` window method. Renderer:
`MessagingChannelsHost` answers `task.link` from its live Agents page entries, and Settings →
Messaging channels → **Continue a task in a chat** (`ContextLinkForm`) issues the code.

## ChatGPT plan provider — Request compatibility

Source: specs/chatgpt-plan-provider-v153.md § Request compatibility

The settings UI identifies when a request will use the ChatGPT plan and links to ChatGPT Settings → Usage. Usage-limit errors keep the provider's request failure visible and link to that settings page; Orvlet does not retry under another account, switch to another provider, or change tool permissions automatically.

## Checkpoint tree: restore and redo — Before a compaction

Source: specs/checkpoints.md § Before a compaction

- Restoring it keeps the active-branch messages of the last turn that had finished before the
  compaction (all of them when the compaction ran as its own `/compact` turn; the turns before the
  interrupted one when it ran inside a turn), and nothing from the compaction itself. The rebuilt
  history has no compaction boundary in it, so the model sees the full, unsummarized conversation
  of that point again. Turns after it leave the conversation and are kept as an undone branch, like
  any restore, so Redo brings the compacted state back.
- It is conversation-only: files and "both" are unavailable with the reason
  `compactionConversationOnly` ("Only the conversation goes back to a compaction; use a turn to
  restore files."). Everything else (CommandInbox admission, CAS, running guard, restore point,
  redo, background-work cancellation) is the conversation restore above.

## Checkpoint tree: restore and redo — Interface

Source: specs/checkpoints.md § Interface

- **Open**: ⇧⌘H / Ctrl+Shift+H (`openCheckpoints`, rebindable in Settings → Shortcuts; not in the
  reserved list or a macOS menu reservation, unique among the defaults), or **Checkpoints…** in the
  command palette while a task is open. Both ask the open task's pane through a window event
  (`packages/ui/src/v4/checkpointTreeRequests.ts`); with no task open a toast says so.
- The dialog has a `listbox` of checkpoints on the left (↑/↓ move, Home/End and Page Up/Down jump,
  Enter moves focus to the Restore/Redo button; nothing is restored without pressing it). Each option
  has an accessible label such as "Turn 2, Add a README, 3 files" or "Undone branch, Undid turns
  3–4, restored at 10:42". The details on the right show the files the checkpoint changed, the mode
  choice (a `radiogroup`; unavailable modes are disabled with their reason) and the restore preview:
  how many turns leave or come back to the conversation and every file that changes, with its status
  and an expandable diff. External edits are listed with **Keep my edits** and **Overwrite (saved
  for Redo)**; Restore stays disabled until one is chosen.
- After a restore a toast summarizes it with **Redo** (10 s), which applies the new restore point
  with the same mode. If Redo is blocked (for example by a new external edit), the dialog opens on
  that branch so the user can decide.
- After a restore that wrote files, the runtime adds a system reminder to the model context naming
  the changed files, so the nex …

## Chronicle: local screen memory — Turning it on

Source: specs/chronicle-screen-memory.md § Turning it on

- Settings → Computer Use → **Screen memory (Chronicle)**, off by default
  (`AppSettings.chronicleEnabled`). Options: capture interval (`chronicleIntervalSeconds`, 30–600,
  default 60), keep for (`chronicleRetentionDays`, 1–30, default 7), **Never record** apps
  (`chronicleExcludedApps`, names or bundle ids, at most 100) and **Record web browsers**
  (`chronicleRecordBrowsers`, off by default).
- **Browsers are skipped by default.** A private window (Safari Private Browsing, Chrome / Arc /
  Edge / Brave incognito) cannot be told apart reliably from outside the browser: its title does
  not always say so and the accessibility attributes that would are not public or need the
  Accessibility permission. So Chronicle skips every window of a known browser (by bundle id:
  Safari and Safari Technology Preview, Chrome and its channels, Chromium, Arc, Edge, Brave, Opera,
  Vivaldi, Firefox, Orion, Zen, DuckDuckGo, SigmaOS) unless the user turns on **Record web
  browsers**, whose description says that private windows are then detected only by their title.
- Every Chronicle setting, including **Record web browsers** alone, applies as soon as it is saved
  (`isChronicleSettingsPatch`); none waits for a restart.
  Orvlet's own built-in browser is part of Orvlet and never recorded.
- It needs the Screen Recording permission of Orvlet (the same one Computer Use and window capture use).
  Chronicle never asks for it: it checks with `CGPreflightScreenCaptureAccess` through the helper's
 …

## Clean pro UI climb — Phase 4 as built (side panes and device tools)

Source: specs/clean-pro-ui.md § Phase 4 as built (side panes and device tools)

- **4a Side pane.** The activity bar row becomes the pane title row: the active surface's title on the
  left (`side-pane-title`, `text-ui-base font-medium`) and the Changes / Files / Browser / Canvases switch as
  tonal ghost pills on the right (same testids, shortcuts and `aria-pressed`). The tab strip below it is the
  one tab strip: 40px high, the tab list, the add-tab menu, then one icon cluster. In the cluster Split right
  and Split down are icon-only ghost buttons (testids `side-pane-split-right` and `side-pane-split-down`
  kept) with tooltips, the area grip loses its "Code" text (name and tooltip stay), and a "More pane actions"
  overflow menu (`side-pane-more-actions`) lists Open a surface, Split right and Split down with labels. Per-group
  bars use the same icon buttons with tooltips. The Tools landing is renamed "Open a surface": the same cards
  and labels, drawn as quiet ghost rows instead of bordered boxes; the empty split group uses the same list.
- **4a follow-up (council r1 close-out).** The two split icons left the
  tab strip at every width (merged with ui-clean-6's round 2 rule: no icon-only clusters in the strip); Split right and
  Split down live only in the labeled "More pane actions" menu, so the active tab keeps a readable label. Every pane action
  is also a command palette entry while a side pane is shown: "Side pane: Open a surface", "Side pane: Split right" and
  "Side pane: Split down" (`lib/sidePaneCommandBridge.ts`; the visible pane registe …

## Per-run CLI configuration overrides — Single owner and precedence

Source: specs/cli-run-overrides.md § Single owner and precedence

The adapter's existing config schema validates and converts the patch. CLI
validation rejects unknown keys rather than using file compatibility behavior
that silently drops them. It never loads another configuration file or owns a
second effective settings store. The existing ConfigFactory remains the only
merge owner and `/debug-config` derives provenance from that actual merge.

## Per-run CLI configuration overrides — Declared-key coverage audit

Source: specs/cli-run-overrides.md § Declared-key coverage audit

| Keys                                                      | Existing consumer / boundary                                                                                                                                                                       |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `modelStream.idleTimeoutMs`                               | App model adapter stream-idle timeout.                                                                                                                                                             |
| `permission.*`                                            | Existing runtime mode and permission policy; mode admits the CLI subset, with dedicated flags winning.                                                                                             |
| `storage.dir`, `storage.sessionDbPath`                    | App storage adapters and startup session-store resolver; separate provider-registry paths are unaffected.                                                                                          |
| `network.*`                                               | Existing model/execution/MCP/HTTP adapters; no new connection or proxy owner.                                                                   …

## Per-run CLI configuration overrides — Compaction and rewind switches (2026-09-29)

Source: specs/cli-run-overrides.md § Compaction and rewind switches (2026-09-29)

`features.compact` and `features.rewind` were the last declared keys that refused. Both now reach
their owners (table above). With automatic compaction off, a conversation that outgrows the model's
context fails with the provider's context error instead of being summarized; nothing is retried.
Verification: `apps/orvlet-cli/packages/bootstrap/test/feature-switches.test.ts` (a real app, a
real SQLite store and a scripted loopback model that reports prompt sizes): the default compacts a
full small context and `--disable compact` produces no compact boundary; `--disable rewind` answers
`/rewind latest` with the sentence above while `/rewind status` still works and the default runs
the rewind. `adapters/test/cli-config-overrides.test.ts` parses both switches.

## CLI self-update (`orvlet update`) — Install sources

Source: specs/cli-self-update.md § Install sources

| Source | How it is recognized | What `orvlet update` does |
| --- | --- | --- |
| `standalone` | a Node single-executable binary (`node:sea` `isSea()`) | checks, downloads, verifies and replaces the binary |
| `app-bundle` | the executable or script is inside an `.app` bundle | says the CLI updates with the Orvlet app (Settings → What's new) and changes nothing |
| `source` | the script is inside a checkout (`apps/orvlet-cli` with a `.git` above it) | says to update the checkout (`git pull`, then build) and changes nothing |
| `script` | any other Node script | says it cannot update this installation and changes nothing |

## CLI task commands: /usage, /export, /import and /tasks — Implemented scope

Source: specs/cli-task-commands.md § Implemented scope

The command center exposes `/usage`, `/export`, `/tasks` and file-based `/import` in the TUI.
`orvlet -p` routes these commands locally: usage, export and task listing/archive changes work;
import and opening a task require the TUI. These commands never submit a prompt to a model.
Task opening uses the existing resume path and rebuilds the app for the selected task's stored local
directory, including an existing worktree directory. It never changes another session's working
directory or merges state because paths match. Remote identities are never opened or archived by
this CLI. Export creates a new 0600 file exclusively; import reads
one regular file with a 20 MiB limit, including a file that grows while read. Workspace filters
accept quoted paths with spaces; unmatched quotes fail with usage.

Cursor database access, the standalone `orvlet tasks` command, `/worktree` and `--worktree` are
**planned**, not implemented. Their design is retained below as future work. The Cursor converter
is pure and available, but no database reader is connected; `/import cursor` explicitly reports
that the capability is unavailable. Existing saved data is not migrated.

## CLI task commands: /usage, /export, /import and /tasks — Ownership and paths

Source: specs/cli-task-commands.md § Ownership and paths

- The CLI's in-process runtime (`createOrvletApp`, one app per open session, replaced by `/new`,
  `/resume`, `/fork`) owns sessions, models and the transcript. The command center
  (`cli/src/command-center/`) decides and formats; bootstrap owns every read or write of the agent
  session store through public functions exported from `@orvlet/bootstrap`
  (`readOrvletUsageStats`, `listOrvletSessions`, `setOrvletSessionArchived`,
  `importOrvletTaskBundle`, `readOrvletContinuationDigest`), each opening the same store the
  sessions use, like `listOrvletSessions` already does. Results that cross into the CLI are
  validated at runtime (`appUsageSnapshotSchema`, `parseTaskBundle`).
- The TUI owns only layout and input: it shows results, pickers and a prefilled draft, and follows the existing
  resume result. It never reads files or the store.
- The CLI owns files it writes (`/export`) and bounded reads of the file the user selects (`/import`).
- Workspace identity is `workspaceIdentity?.trim() || workspacePath`. Sessions the CLI creates have
  no workspace identity (a local workspace); sessions a desktop Host created for a remote
  workspace carry one (`SessionInfo.workspaceID`). A path alone never selects or merges such a
  session.

## CLI task commands: /usage, /export, /import and /tasks — Private `!!` rows

Source: specs/cli-task-commands.md § Private `!!` rows

- `/export` reads the transcript through `loadSessionTranscript`, which drops every private row
  (`withoutPrivateShellMessages`); every exported file says so in its header ("Private shell
  commands (`!!`) and their output are not included."), and the command's reply repeats it.
- `/worktree`'s summary digest is built from `readModelVisibleMessages` (private and shell-carrier
  rows removed) with `buildTaskContinuationDigest`, which filters again.
- `/usage` shows task titles only; a task opened with a private command is titled "Shell command".

## CLI task commands: /usage, /export, /import and /tasks — /usage

Source: specs/cli-task-commands.md § /usage

`/usage [7d|30d|all]` (default `30d`) shows local usage analytics computed from the agent database
with the same aggregation as the desktop's `v4/usage/stats` (`buildAppUsageSnapshot`) in the
local time zone:

## CLI task commands: /usage, /export, /import and /tasks — /export

Source: specs/cli-task-commands.md § /export

`/export [--format markdown|bundle] [path]` saves the open task.

- Content: real user messages, assistant text and one line per tool call (name, subject — command,
  file, URL, pattern or query — and status). Reasoning, tool output and attachments are left out.
  Private `!!` rows are left out (above).
- Every string passes the export redaction (`redactExportText`: keys, tokens, credentials in URLs,
  home-folder paths). The reply gives the number of redacted values.
- `markdown` (default): a title heading, the header line "Exported from Orvlet on <date>. Secrets,
  tokens and home-folder paths are redacted. Private shell commands (`!!`) and their output are not
  included.", then `## User` / `## Assistant` sections, tool lines as `> **Tool** Bash `…`
  (completed)`, code fences longer than any backtick run inside.
- `bundle`: an `orvlet-task` version 1 file (`specs/task-bundles.md`, `buildTaskBundle`), which
  `/import` and the desktop's Import task… read back.
- Path: default `<workspace>/<title words>-<YYYY-MM-DD>.md` (or `.orvlet-task.json`); a relative
  path resolves against the workspace. An existing file is never overwritten ("<path> already
  exists. Choose another path."); the parent folder must exist; the file is created with mode 0600.
- A task without messages: "Nothing to export yet." Works in the TUI and in `orvlet -p`.

## CLI task commands: /usage, /export, /import and /tasks — /import

Source: specs/cli-task-commands.md § /import

`/import <path>` and `/import cursor [conversation id]` add a conversation from a file or another
tool as a **new task** in the current workspace and open it. Nothing runs and nothing is sent: the
next message the user writes continues it.

- Files: an Orvlet task bundle or the older conversation export, a Claude Code session (`.jsonl`) or
  a Codex session (rollout `.jsonl`), detected and converted by `readTaskImportFile` (at most
  20 MiB). The same untrusted-content rules as the desktop import apply (`specs/task-bundles.md`):
  a leading notice, tool calls as "[Imported tool call, not run] …" lines, redaction, no model,
  mode, permission rule or trust decision from the file.
- **Planned Cursor reader** (not implemented, local and read-only): `/import cursor` opens Cursor's chat database
  `<home>/Library/Application Support/Cursor/User/globalStorage/state.vscdb` (macOS) or
  `<home>/.config/Cursor/User/globalStorage/state.vscdb` (Linux) with SQLite in read-only mode and
  lists its composer conversations (`cursorDiskKV` rows `composerData:<id>`; messages inline in
  `conversation` or as `bubbleId:<composerId>:<bubbleId>` rows) newest first, at most 100, in a
  picker; Enter imports the chosen one (`/import cursor <id>`). Bubble type 1 is the user, type 2
  the assistant; a bubble's `toolFormerData.name` becomes an imported tool line. Cursor's files are
  never written, copied or watched. The format is Cursor's private storage, not a documented
  interface: records that do not have this shape are skipped and counted in the reply; a missing
  database says "No Cursor chat history was found at <path>."
- Creation: bootstrap `importOrvletTaskBundle` validates the bundle again with `parseTaskBundle`,
  converts i …

## CLI task commands: /usage, /export, /import and /tasks — /tasks

Source: specs/cli-task-commands.md § /tasks

- `/tasks new [title]` creates, persists and opens a local task through the same app replacement
  path as `/new`. The optional title is explicit user metadata, never a model prompt. The default
  title is "New task". `/tasks rename <id> <title>` renames the currently open task through the
  runtime title command and its existing title event. Open another task before renaming it;
  this avoids writing behind a runtime owned by another client. Titles must be nonempty, at most
  256 characters and contain no control characters. Both operations require an idle TUI.
- `/tasks stop [full-current-id]` cancels this TUI's active turn through its existing AbortController.
  It does not stop another client's runtime, manufacture completion, or cancel unrelated tasks.
  A different id is refused; an idle task reports that no turn is running. Cancellation completes
  through the normal runtime event/finalization path. Other `/tasks` commands are refused while
  a turn runs and never become steering prompts. These commands do not accept attachments.

- `/tasks [--all] [--status active|archived|all] [--workspace <identity>] [text]` opens a picker:
  title (or id), short id, status, workspace identity (with "(remote)" when the session carries a
  workspace identity), updated and created times; newest updated first, at most 100; typing
  filters by title, id and identity. Enter opens the task (`/tasks open <id>`).
- Scope: by default this workspace only, which means sessions whose directory is the workspace
  path **and** that carry no workspace identity (`workspaceID: null`). `--workspace <identity>`
  lists the sessions whose stored identity is exactly that value, or, when no session carries it,
  the local sessions of that path. `--all` lists every workspace. Remote-identity sessions are never
  mixed into a local listing because their path matches.
- Status: `active` (default) hides archived tasks, `archived` shows only them, `all` both. Archive
  state is the agent store's `time.archived` (the runtime refuses to resume an archived session);
  the desktop's own task archive in the Host's task index is separate state and is not changed.
- `/tasks open <id>` resumes the task in this TUI (like `/resume <id>`). It refuses an archived
  task ("This task is archived. Unarchive it first: /tasks unarchive <id>.") and a task with a
  remote workspace identity ("This task belongs to the workspace <identity>. Open it from the Orvlet
  window that owns that workspace."), so a remote session id is never resumed against a local
  path …

## CLI task commands: /usage, /export, /import and /tasks — Planned /worktree and --worktree (not implemented)

Source: specs/cli-task-commands.md § Planned /worktree and --worktree (not implemented)

- `orvlet --worktree [name]` (with the TUI or `-p`) creates a managed worktree of the current
  repository from its `HEAD` and runs in it: the workspace is the worktree directory. `name` is the
  branch slug source (default `task`). Uncommitted changes are not carried.
- `/worktree [--clean] [next step]` in the TUI continues the open task in a new worktree, as the
  desktop does (`specs/worktrees.md`, "Continue a task in a new worktree"): (1) the task is
  summarized with its own model exactly as for `/fresh` (`buildTaskContinuationRequest("fresh")`,
  `generateWorkspaceText`, query source `task_continuation`, 1,200 output tokens, 120-second
  deadline); a failed or empty summary creates nothing; (2) the worktree is created from `HEAD`,
  carrying uncommitted changes unless `--clean`; (3) a new task starts in the worktree and the TUI
  switches to it (workspace path and branch in the result); its first message is the continuation
  message of `specs/worktrees.md`, sent when a next step was given and otherwise left in the
  composer. The source task is not changed. Refused while a turn runs, outside a Git repository,
  with nothing to summarize ("Nothing to summarize yet."), and while no model is set up.
- Layout and safety follow `specs/worktrees.md`: `~/.orvlet/worktrees/<repoHash>/<taskId>`
  (`repoHash` from the real path of `git rev-parse --git-common-dir`), metadata in
  `.meta/<taskId>.json` (`createdBy: "user"`, `continuedFrom: { sessionId, title, workspacePath }`
  fo …

## CLI task commands: /usage, /export, /import and /tasks — Commands only in the TUI

Source: specs/cli-task-commands.md § Commands only in the TUI

`/import` answers "This command is only available in the terminal UI." in
`orvlet -p` / `orvlet exec`. `/usage`, `/export` and task listing/archive work in both; opening a task requires the TUI. `/worktree` is not registered.

## Voice input in the terminal CLI — Helper

Source: specs/cli-voice.md § Helper

- The CLI speaks the helper wire protocol version 5 through the shared client
  (`@orvlet/shared/node/voice-helper-client`, the same code the desktop's Main uses).
- Which helper: `ORVLET_VOICE_HELPER` when it is an absolute path to an executable file; otherwise
  the helper inside an installed Orvlet app (`/Applications/Orvlet.app/Contents/Resources/voice/orvlet-voice`,
  then `~/Applications/…`). Without one, `/voice` says "Voice input needs the Orvlet app's voice
  helper (install Orvlet, or set ORVLET_VOICE_HELPER)." and does nothing else. Nothing is downloaded.
- The helper runs only while a dictation or a status/permission request runs, and is stopped when it
  ends (stdin closed and the process killed), so the microphone is released at once.
- Language: `system` (the Mac's current locale); punctuation on.

## Voice input in the terminal CLI — Transcription engine

Source: specs/cli-voice.md § Transcription engine

The CLI uses the transcription engine chosen in Orvlet's Settings → Voice: the desktop settings file
`{home}/.orvlet/v2/setting.json` (`home` = `$ORVLET_DESKTOP_HOME_DIR`, else `$HOME`, the same file
`orvlet engine up` reads), read again at every `/voice`.

- **Local Whisper with Silero VAD (Orvlet Engine)** (`voiceDictationEngine: "localWhisper"` with both
  `voiceWhisperModelPath` and `voiceSileroVadModelPath`, `specs/voice-silero-whisper-v153-row1124.md`):
  the helper only records (`start` with `mode: "conversation"`, `recognize: false`, `stream: true`),
  and its 16 kHz PCM goes to the `/v1/realtime` route of a private Orvlet Engine process through the
  connector the desktop uses (`@orvlet/shared/node/engine-realtime-transcription`). The engine's
  Silero VAD finds each utterance and its Whisper checkpoint transcribes it; the status line shows
  Whisper's partial text. The dictation ends 2.5 seconds after the last utterance was transcribed
  (an utterance still being spoken keeps it open), after 60 seconds (an utterance being spoken is
  finished first), or when newly sent input cancels it. The text is the transcribed utterances joined
  with spaces. Only microphone access is needed (no Speech Recognition access); the model folders are
  read in place and nothing is downloaded.
- `localWhisper` without both folders: `/voice` answers "Choose a Whisper checkpoint folder and a
  Silero VAD model in Orvlet's Settings → Voice, or choose another transcription engine." and starts
  nothing.
- Any other choice (or no settings file): the helper's on-device Apple recognizer, as described below.

**Private engine.** The executable is `$ORVLET_ENGINE_EXECUTABLE`, else the installed app's
(`/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine`, then the same under
`~/Applications`), the order `orvlet engine up` uses; without one, `/voice` answers "Local Whisper
needs the Orvlet Engine: install Orvlet, or set ORVLET_ENGINE_EXECUTABLE." and
`ORVLET_DISABLE_ORVLET_ENGINE` refuses it the same way. The CLI starts it on the first local Whisper
dictation, in its own process group behind the parent-death watchdog, sends `hello` with a random
token (kept only in the CLI's memory, never in argv, the environment or a file) and the engine
options `orvlet engine up` builds, and accepts `ready` only from the process it started within 20 s.
The engine listens only on 127.0.0.1. It stays up for 3 minutes after a dictation, so the Whisper
model stays loaded, and is then ended (stdin closed, SIGTERM, SIGKILL); it also ends when the CLI
exits. A running `orvlet engine up` daemon is not used: only an attached app receives its token.

## Voice input in the terminal CLI — Commands (TUI)

Source: specs/cli-voice.md § Commands (TUI)

| Command | Effect |
| --- | --- |
| `/voice on` | Turns voice input on (`~/.orvlet/cli/voice.json` `{ "version": 1, "enabled": true }`, mode 0600). Nothing is recorded. |
| `/voice off` | Turns it off. |
| `/voice allow` | Asks macOS for microphone access and, on macOS 14–25 when needed, Speech Recognition access (the helper's `requestPermission`). This is the only command that can show either macOS prompt, and only when voice is on. |
| `/voice` | Dictates one utterance into the draft: the text replaces the command in the composer, to edit and send with Enter. |
| `/voice send` | Dictates and sends the text as if typed: a prompt when idle, a steering message while a turn runs (the same path as typed input). |

- When voice is off, every command but `/voice on` answers "Voice input is off. Turn it on with
  /voice on." When the microphone permission is not `granted`, dictation answers "Microphone access
  is needed. Run /voice allow, or allow <app> in System Settings → Privacy & Security →
  Microphone." and never starts the helper's audio (the helper refuses too). On macOS 14–25, the
  `sfSpeech` recognizer also requires Speech Recognition permission. When it is not `granted`,
  dictation identifies that permission and does not start; `/voice allow` requests it after
  microphone access is allowed, while a previously denied or restricted state directs the user to
  System Settings → Privacy & Security → Speech Recognition. On macOS 26 and later, `SpeechAnalyzer`
  reports `notRequired` and `/voice allow` does not show a second prompt. macOS attributes these
  permissions to the app that runs the CLI, so `<app>` is that app. It is found first by the app
  bundle macOS records for processes an app starts (`__CFBundleIdentifier`: Cursor
  `com.todesktop.230313mzl4w4u92`, Windsurf `com.exafunction.windsurf`, VSCodium `com.vscodium`,
  Visual Studio Code `com.microsoft.VSCode` and `com.microsoft.VSCodeInsiders`), then by Cursor's own
  variable (`CURSOR_TRACE_ID`) when `TERM_PROGRAM` is `vscode` (Cursor and Windsurf are Visual Studio
  Code forks and set `TERM_PROGRAM=vscode` too), then by `TERM_PROGRAM` (Terminal, iTerm, Visual
  Studio Code, WezTerm, Ghostty, Warp, kitty, Alacritty, H …

## Voice input in the terminal CLI — Remote dictation with this Mac's microphone (row 1685)

Source: specs/cli-voice.md § Remote dictation with this Mac's microphone (row 1685)

An Orvlet CLI running on another machine (reached over the user's own SSH) can dictate with this
Mac's microphone. Audio never leaves this Mac: the Mac records and transcribes with the user's
configured engine (the helper's on-device recognizer or local Whisper, exactly as `/voice` above)
and only the transcript text crosses the user's SSH tunnel.

- **Mac side, explicit start.** `orvlet voice serve` starts a dictation server bound to
  `127.0.0.1` only (default port 47815, `--port <n>` to choose; a port in use is an error). It
  generates a random 32-byte token (kept in memory and printed nowhere except as described below)
  and prints "Remote dictation is listening on 127.0.0.1:<port> until you press Ctrl-C." Nothing
  listens unless the user ran this command; it ends on Ctrl-C (SIGINT/SIGTERM) and closes every
  connection. The Mac's own voice setting and microphone permission apply: voice must be on here
  (`/voice on`), and dictation needs the microphone permission of the terminal app on this Mac
  (`/voice allow`), else each remote request answers that message and records nothing.
- **With SSH (`orvlet voice serve --ssh <destination> [--remote-port <n>] [-- <remote orvlet
  arguments>]`).** The remote end of the tunnel listens on `127.0.0.1:<remote port>` on the remote
  host; it is the Mac's port unless `--remote-port` chooses another (for a shared remote host where
  that port is taken, or a remote host that is this same machine). The Mac first writes the
  connection file on the remote host through `ssh <destination>` with the remote command
  `umask 077 && mkdir -p ~/.orvlet/cli && cat > ~/.orvlet/cli/remote-mic.json`, piping
  `{ "version": 1, "port": <remote port>, "token": "<token>" }` on stdin (the token is never on a
  command line or in an environment variable). It then runs `ssh -o ExitOnForwardFailure= …

## Voice input in the terminal CLI — Ownership

Source: specs/cli-voice.md § Ownership

The TUI owns the draft and the status line; the CLI's voice module (`cli/src/voice/`) owns the
helper process, the private Orvlet Engine process (`cli-voice-engine.ts`) and the one dictation in
flight (a second `/voice` cancels the first; `cli-voice-whisper.ts` runs a local Whisper one). The
runtime and the session are unchanged: dictated text reaches them exactly like typed text.

## Voice input in the terminal CLI — Verification

Source: specs/cli-voice.md § Verification

`apps/orvlet-cli/packages/cli/test/cli-voice.test.ts`: the real CLI voice module against fake helper
processes speaking protocol version 3 with scripted permissions and audio
(`tests/fixtures/fake-voice-helper.mjs`, never a device): off by default, `on`/`off` persistence,
permission missing without a start (and the app it names: Cursor and Windsurf told apart from
Visual Studio Code by bundle identifier or `CURSOR_TRACE_ID`), sequential microphone and
Speech Recognition authorization on `sfSpeech`, no Speech Recognition request on `SpeechAnalyzer`,
and no start when the legacy engine lacks that permission; partials and the pause rule, cancel, the
helper stopped afterwards, and the actual TUI (`@mbears/opentui-react` test renderer) putting a
dictation into the draft and sending `/voice send` as a steering message during an active turn.

`apps/orvlet-cli/packages/cli/test/cli-voice-outcomes-row1358.test.ts` adds terminal error,
cancellation/supersession, natural success, missing-session failure and cancellation-during-stop
checks through that helper. The actual TUI renderer verifies failed dictation cannot populate a
draft, start an idle prompt or steer an active turn; `/voice off` uses its existing abort path.

`apps/orvlet-cli/packages/cli/test/cli-voice-real-path-row1358.test.mjs` (opt-in: needs the built
helper and CLI, an Orvlet Engine executable and the two local models) drives the stock built CLI in a
private PTY with the real helper reading `say` recordings through `--allow-test-audio`, the real
private Orvlet Engine (Silero VAD + Whisper) and a scripted loopback provider selected as the
default model. Every CLI process runs under the repository's offline Seatbelt profile (loopback
only, no name resolution: the fixture mirrors `buildOfflineSeatbeltProfile` including the
mDNSResponder socket rule of commit 819fe367f, and first proves that a TCP connection to 1.1.1.1 is
refused with `EPERM`, that `example.com` does not resolve while `localhost` does, and records an
unsandboxed control lookup). Status messages are matched as the TUI shows them: the sidebar's
Status row cuts a message longer than 40 cells to 37 cells and "...". It checks consent, an idle spoken
prompt, a spoken steering message inside a running turn (sent with the typed-input delivery `auto`:
the runtime holds it as the running turn's pending input and the model receives it once, after
that turn's tool call, result and answer, in the same conversation; it is not an inline guide), review (`/voice` fills the draft, nothing is
sent until the edited text is submitted), a lost microphone, cancellation by other input, that every
turn used the selected model (requests of the runtime's memory extraction subagent are told …

Owner check (not run: it needs a microphone and can show macOS prompts): with the installed app,
`/voice on`, `/voice allow` (grant microphone access and, on macOS 14–25, Speech Recognition
access), `/voice` and speak once; confirm the text arrives and the microphone indicator turns off
afterwards.

## Client protocol extensions (v537 comparator refresh, batch H2-protocol) — Effective config and atomic writes (row 1925; extends 915)

Source: specs/client-protocol-extensions.md § Effective config and atomic writes (row 1925; extends 915)

- `_orvlet/config/read { cwd, keyPrefix? }` returns `{ version, userConfigPath, entries, files,
  diagnostics, truncated, requirements }`: the redacted effective layered configuration of that
  folder with each value's origin (the `/debug-config` provenance report, `specs/config-provenance.md`:
  `entries[].sources` name the layer, label and file) and the active managed requirements
  (`specs/managed-policy.md`: allowed permission modes, sandbox modes and networks, MCP allowlist, and
  whether plugin policy, a restricted profile or managed hooks are set). `version` identifies the user
  file's content.
- `_orvlet/config/write { cwd, edits: [{ keyPath, value, mergeStrategy? }], expectedVersion? }`
  applies one or several edits atomically to the user's config file. `keyPath` is a dotted path
  (`features.compact`); `value` replaces the key (`mergeStrategy: "replace"`, default), is merged
  into an existing object (`"upsert"`), or removes the key when `null`. Every edit is validated alone
  and all together against the strict configuration schema first; one invalid edit, an unknown key or an
  edit that managed requirements forbid (a permission mode the administrator disallows) rejects the
  whole batch with `-32602` (`data.reason`: `invalid_edit` with `editIndex` and `keyPath`,
  `invalid_result`, `managed_requirement`) and nothing is written. A stale `expectedVersion` answers
  `version_conflict`. The file is replaced through a temporary file and a rename; keys the call did n …

## CLIProxyAPI hub as a read-only limits source (row 3120) — Protocol and interface

Source: specs/cliproxy-hub-row3120.md § Protocol and interface

The Settings card is **Settings → Secrets → CLIProxyAPI hub**. It shows the URL, whether a key is
saved (never the key), an enable switch (default off), Save, Connect and Remove. Connect performs
the same single read as the limits view and reports the account/window count or the exact failure.

The limits view (`ProviderRateLimitsDialog`, opened by `/limits`) keeps its existing
provider-header section. When a hub is configured it adds a separate read-only section with a
**Refresh hub limits** button, the source/freshness line, and one entry per account. Nothing in
that section can reset, redeem, disable, sign in or change an account.

## Cloud provider credentials and request options — Endpoint formats

Source: specs/cloud-provider-credentials.md § Endpoint formats

| API format | Credential source | Requests go to |
| --- | --- | --- |
| `bedrock-converse` | `aws`, or none (a Bedrock API key sent as `Authorization: Bearer`), or `command` | `{baseUrl}/model/{modelId}/converse-stream` (streaming) or `/converse` |
| `anthropic-messages` | `aws` | Bedrock InvokeModel: `{baseUrl}/model/{modelId}/invoke-with-response-stream` or `/invoke` |
| `anthropic-messages` | `google-adc` | Vertex AI: `{baseUrl}/publishers/anthropic/models/{modelId}:streamRawPredict` or `:rawPredict` |
| `openai-chat-completions` | `google-adc` | Vertex AI's OpenAI-compatible endpoint (`{baseUrl}/chat/completions`), for Gemini and other Vertex models |

## Code map (local code index) — Goal

Source: specs/code-map.md § Goal

Everything is computed and stored on this Mac by the window's Local Host. Nothing is uploaded.
Embeddings are optional, are made only when the user presses **Build embeddings**, and use the
embeddings provider the user chose in Settings → Knowledge (an OpenAI-compatible endpoint the user
configured, or the Orvlet Engine's chosen encoder; `specs/knowledge-collections.md`, "Embeddings").

## Code map (local code index) — Hybrid code search

Source: specs/code-map.md § Hybrid code search

- **Chunks.** Each file is cut along its syntax: one chunk per top-level definition; a class longer
  than 1,600 characters gives a header chunk (its lines up to the first member) and one chunk per
  method; the lines before the first definition form a header chunk. A chunk's text is at most 1,600
  characters (longer scopes are cut, their line range kept) and carries path, line range, qualified
  symbol name and a sha256 of its text.
- **Signals.** (1) **Exact**: chunks containing the whole query (case-sensitive, then insensitive),
  ranked by occurrence count — the signal a `ripgrep` literal search gives; (2) **BM25** over the
  chunk's path, symbol name and text with the knowledge tokenizer (camelCase and acronym splitting);
  (3) **Vector**: cosine similarity of the query embedding to chunk vectors of the current provider
  identity, only when the index holds at least one such vector. The ranked lists are fused with
  reciprocal-rank fusion (`1 / (60 + rank)` per list). The result says which signals were used.
- **Embeddings are explicit.** Only **Build embeddings** (Settings → Code map) embeds, and it embeds
  only chunks whose text hash or provider identity differs from their stored vector, in batches of
  32 through the knowledge embeddings provider (same limits, redirect refusal, key handling and
  engine rules). Refreshes before agent calls never embed, never start the engine and make no
  network request; changed chunks lose their vector until the next **Build embed …

## Code map (local code index) — Interface: Settings → Code map

Source: specs/code-map.md § Interface: Settings → Code map

- Status: Not built / Building N of M files… / Built <time> with files, definitions, references,
  search chunks, languages, skipped files (expandable with reasons), limit warnings, the last error.
- **Build code map** / **Refresh**, **Check freshness** (added / changed / removed counts),
  **Delete code map** (confirmation; the project's files are never touched).
- **Embeddings**: the Knowledge provider in use (or "No embeddings provider. Choose one in Settings →
  Knowledge."), chunks with current vectors, **Build embeddings**, the last embedding error.
- **Preview** with tabs: **Map** (budget 512/1,024/2,048/4,096 and focus files/symbols), **Symbols**
  (fuzzy lookup), **Architecture** (Mermaid diagram), **Search** (hybrid search) and **Topics**. The preview calls
  the same functions the tool calls; its text is shown literally.
- Remote projects show "Code maps for remote projects are not supported." and no actions.

## Co-editing a file in a shared session (CRDT) — Goal

Source: specs/collab-coediting.md § Goal

While a task is shared with a guest (`/collab`), the host can open one file of that task's project
for **co-editing**: the host (in Orvlet's file editor) and the guest (in their browser) type in the
same text at the same time, see each other's cursor and selection, and their concurrent edits merge
without conflicts or lost keystrokes. The merge is done by a CRDT (Yjs): both sides keep a replica of
the document and exchange Yjs updates, so edits made while the other side's updates are still on the
way combine the same way on both sides. Edits the agent makes to the file on disk reach the shared
text when the host's editor loads them (below). The guest never saves, opens other files or sees
anything the sharing session does not already show.

## Co-editing a file in a shared session (CRDT) — Ownership and event order

Source: specs/collab-coediting.md § Ownership and event order

- **Messages** are y-protocols messages framed like y-websocket: a varint type (0 sync, 1 awareness,
  2 chunk) followed by the payload (sync step 1, sync step 2 or update; an awareness update; a piece of
  a larger message), base64 in JSON. `packages/shared/src/collab-coedit-peer.ts` (`CoeditPeer`) is the
  one implementation used by the host and the guest: it answers sync step 1 with step 2 (computed
  against the other side's state vector, so only what that side lacks), applies step 2 and updates
  with the remote origin, sends every local update and awareness change, and never echoes a remote
  update back.
- **Chunks.** A message longer than 192 KiB is sent as type 2 pieces `{ id, index, count, bytes }` of
  at most 192 KiB each (so every relayed message stays under Main's 256 KiB limit, and a guest post
  under 1 MiB). The receiver keeps one message being reassembled at a time; a piece of another id,
  out of order, or a total over the document cap drops it. A chunked sync step 2 is how a document
  larger than one message reaches the other side.
- **Only the shared text.** Before applying a sync step 2 or update from the other side, the peer
  decodes it (`Y.decodeUpdate`) and refuses it unless every item's parent is the top-level `content`
  text itself (no other top-level types, no map keys, no nested types); a refused update is not
  applied. After applying, the whole encoded document (`Y.encodeStateAsUpdate`) must stay within 4 MiB
  (the document cap; 1,000,000 ch …

## Group conversations with people and an AI participant (row 1477) — Verification

Source: specs/collab-group-conversation-row1477.md § Verification

- `tests/collab-group-conversation-row1477.test.ts` (loopback only, two pinned peer clients):
  pinning (a wrong fingerprint is refused before the code is sent; a correct one joins), roles
  (viewer refused for comment/suggest/prompt/doc, commenter can post, contributor can ask the AI,
  role change and removal take effect on the next request and wake the long poll), mentions (guest,
  host, AI), attachments (limits, metadata in the view, content by id, eviction), restrained AI
  (no prompt without `@AI`, one prompt with it, attachment text inside the prompt), and that the
  existing suites still pass.
- `packages/ui/test/collabGroupConversation.row1477.test.ts`: memory refusal, the turn-scoped tool
  denylist and the wrapped attachment.
- Real app (`node scripts/verify-collab-group-conversation.mjs`, isolated profile, scripted loopback
  model): `/collab`, start sharing on This Mac only, two pinned peer clients join, roles set in the
  dialog, a people-only message does not start a turn, a contributor's `@AI` message with an
  attachment is refused while memory is on, the host turns memory off from the dialog, the same
  message then runs one real turn whose request carries the attachment and no memory tools, the
  answer reaches both peers, a viewer's post is refused, removal revokes at once.

## Guest question inbox on a view-only collab share (row 3155) — Goal and exact boundary

Source: specs/collab-guest-inbox-row3155.md § Goal and exact boundary

A connected guest of a `/collab` share, including a guest whose role is `viewer`, may submit one
request at a time:

## Live session sharing (`/collab`) — Starting and ending

Source: specs/collab.md § Starting and ending

- `/collab` in a task's composer (a desktop app command, like `/context`; a CLI or custom command of
  the same name wins) opens **Share this task**. It is not offered in temporary chats or before a
  task exists. The same dialog is reachable from the sharing bar (below).
- The dialog lists this Mac's usable addresses exactly like remote control
  (`specs/remote-control.md`, "Off by default"): **Local network**, **Tailscale** and **This Mac
  only** (loopback, for testing). Wildcard, public and IPv6 link-local addresses are refused, and
  Main accepts only an address this Mac has right now. Port: default 47832, 1024–65535.
- **Start sharing** starts a listener on that one address, creates an invitation (URL, pairing code,
  certificate fingerprint) and shows it. Nothing listens before that.
- The sharing session ends, closing the listener and every open request, when the host presses
  **Stop sharing**, when the window that started it closes, when the task can no longer be read in
  that window, after 8 hours, or when Orvlet quits. Nothing about the session is written to disk:
  the certificate, the key, the code and the guest token live only in Main's memory, so a restart
  never resumes sharing.
- **Remove guest** revokes the guest at once: its token stops working, its open requests end with
  401, and the host can create a new invitation for someone else. **New code** replaces the
  pairing code (the old one stops working).
- Switching on **Let the guest send prompts** app …

## Live session sharing (`/collab`) — Guest page

Source: specs/collab.md § Guest page

Served by Main at `/` of the sharing listener (static HTML, CSS and script, no third-party code, no
remote fonts, the same strict content security policy as the remote control page). The co-editing
page `/coedit` is the one exception to "no third-party code": its script bundles Yjs and y-protocols
(MIT, served by Main from the app, never from a CDN; `specs/collab-coediting.md`). Screens:

1. **Join**: the code and a display name (at most 40 characters; default derived from the browser
   like remote control device names).
2. **Task**: the live, redacted conversation, a notice while the task waits for the host
   ("Waiting for the host"), a comment field, a **Suggest prompt** field, and a **Send prompt**
   field only while the host allows it and the task can take one.
3. A clear ended state ("The host stopped sharing." / "The host removed you from this session.").
4. While the host co-edits a file with the guest, the task screen shows **Open the shared file
   (<name>)**, which opens `/coedit` (`specs/collab-coediting.md`).

## Live session sharing (`/collab`) — Verification

Source: specs/collab.md § Verification

- `tests/collab.test.ts`: pairing (join with the code, single use, wrong code, lockout),
  permission boundaries (no approve/deny/answer/stop/mode/model route, strict bodies, prompts
  refused until granted and after the grant is withdrawn), revoke (token refused, open long-poll
  ends, a new code works), stop and quit (listener closed, nothing persisted), header checks, and the
  redacted projection (credentials and home paths removed, pending approvals reduced to
  `waitingForHost`, no tool output or reasoning). All listeners bind `127.0.0.1` through a
  test-only interface list, so no Local Network prompt appears.
- `packages/ui/test/collab.test.ts`: the sharing window's check of a guest prompt (grant, pending
  request, running turn, refused in Edit automatically and Full access) and the untrusted wrapping
  (a forged closing tag or harness tag stays inside the block).
- Held guest requests (`specs/collab-guest-inbox-row3155.md`): the view-only upload route, its
  limits and the task's Send/Dismiss owner are verified by the row 3155 tests named there.
- Real app (isolated profile, This Mac only): `/collab`, start sharing, join with a scripted client,
  comment, grant and send a prompt, remove the guest, stop sharing; what was not exercised is
  reported as such.

## Dry run of a shell command before approving it — What happens (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/command-dry-run.ts`)

Source: specs/command-dry-run.md § What happens (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/command-dry-run.ts`)

1. The agent method `workspace/dryRunCommand { workspace, command, cwd? }` clones the project folder
   into a new temporary folder with `cp -c -R -p` (APFS `clonefile`: no data is copied, times are
   kept). A volume without clones fails with "A dry run needs the project on an APFS volume." Other
   systems answer "A dry run needs macOS".
   For a worktree or submodule project, whose `.git` file points at a Git folder outside the
   project, that Git data is cloned too and the clone's `.git` file points at the private copy
   (`makeCloneGitPrivate`, see `specs/subagent-isolation.md`), so a `git commit` in the dry run
   changes only the copy.
2. The command runs in the clone (its working folder mapped into the clone when it is inside the
   project) through the execution adapter, under the command sandbox: Workspace write for the clone,
   **no network**, and the original project folder and its Git folders explicitly protected
   (`protectedRoots`), so even an absolute path to the original is refused. A private temporary
   folder in the dry run's scratch folder (`privateTemporaryRoot`) replaces the shared temporary
   folders (`$TMPDIR`, `/tmp`, `/var/tmp`, the per-user cache folder) and the home tool caches
   (`~/.npm`, `~/.cache`, …) as the only writable place outside the clone; `TMPDIR`, `TMP`, `TEMP`,
   `XDG_CACHE_HOME` and `npm_config_cache` point into it. Without an enforcing sandbox the dry run is refused.
   Timeout 120 seconds; output up to 64 KB.
3. The clone is …

## Command palette: scopes, actions and the Cmd+K decision (row 3195) — Shortcut decision

Source: specs/command-palette-actions.md § Shortcut decision

Both are ordinary shortcut commands, rebindable in Settings → Keyboard. Someone who wants the palette on
`Cmd/Ctrl+K` rebinds `openCommandCenter` there (the shortcut registry reports the clash and offers to
replace). Orvlet does not hard-wire a chord that another shipped row already owns.

## Command sandbox — Enforcement

Source: specs/command-sandbox.md § Enforcement

- **macOS**: `/usr/bin/sandbox-exec -p <profile>` with a Seatbelt (SBPL) profile generated per
  command by `apps/orvlet-cli/packages/adapters/src/sandbox/seatbelt-profile.ts`. `sandbox-exec` is
  documented as deprecated but is present and enforcing on macOS 27 (verified on build 26A428);
  Apple's App Sandbox requires signed entitlements per executable and cannot confine arbitrary
  child processes. The profile starts from `(deny default)` and allows: process fork/exec, signals
  and process info inside the same sandbox, all file reads, terminal ioctls and pseudo-terminals,
  `sysctl` reads, POSIX shared memory/semaphores, a short list of Mach services needed by ordinary
  command-line tools (directory services, notifications, logging, preferences, FSEvents), and writes
  to the paths below. It does not allow LaunchServices, Apple Events or `launchctl`, so `open`,
  `osascript` to other applications, and job submission cannot start work outside the sandbox. With
  network on it additionally allows `network*` and the DNS, trust-evaluation and keychain services
  that TLS clients need. Last, in every mode, the profile denies reads, writes and Unix-socket
  connections for the terminal host's private folder (`orvlet-th-<uid>-<hash>` in the temporary
  folder, `specs/persistent-terminals.md`), whose token and socket would otherwise let a
  sandboxed command start an unsandboxed shell, and, just before it, for kept provider hosts'
  folders (`run/provider-hosts` under the settin …

## Command sandbox — Private-state guard in Full access (macOS)

Source: specs/command-sandbox.md § Private-state guard in Full access (macOS)

- **Per-project opt-out.** Settings → Command sandbox → this project → **Protect Orvlet's
  credentials** (on by default). Turning it off asks for confirmation with this text: "Shell commands
  the agent runs here could then read Orvlet's saved credentials, server tokens and keys whenever the
  command-line check does not recognize the path. Only do this if a tool you need fails under the
  guard: swift build without --disable-sandbox, xcodebuild, and Electron or Chromium test runners,
  which sandbox themselves and cannot run inside another sandbox. The command-line check still refuses
  commands that name those files." The choice is stored only as
  `privateStateGuardOptOuts: { "<project identity>": true }` at the top of the user-level
  `~/.orvlet/cli/command-sandbox.json` (the identity is `workspaceIdentity?.trim() || workspacePath`);
  the project's sandbox policy is not copied or changed. Nothing inside the repository can set it.
- **Global override.** `privateStateGuard: "on" | "off"` at the top of the same file; absent means
  `on`. `off` turns the guard off for every project. An unreadable or invalid file keeps it on.
- **The agent cannot change it.** `command-sandbox.json` (and its temporary and lock files) is
  private state (`specs/tool-approvals.md`), so no agent tool or command can read or write it; only the
  Settings page (through the Host) writes it.
- **Fails closed.** When a command asks for the guard on macOS and Seatbelt is not available, it is
  refused  …

## Command sandbox — Deny-read rules

Source: specs/command-sandbox.md § Deny-read rules

A project or default policy (and a permission profile, `specs/permission-profiles.md`) may list
paths nothing may read: `denyRead`, at most 64 entries (ledger row 1739; Settings → Command sandbox →
**Never read these paths**, one per line):

- **File tools** (every tool with a file path, `fileToolPathShape`) are refused before the
  secret-file and private-state checks: "Reading <path> is blocked by your deny-read rule <entry>
  (Settings → Command sandbox). Do not try to read it another way." The path as written and its
  resolved target are both checked. A folder Grep leaves matching files out of its results. A hook
  that rewrites the input to such a path is refused too.
- **Shell commands on macOS**: the Bash tool sends the entries with the request
  (`ExecutionSandboxPolicy.denyRead`) and the adapter compiles them with the real paths of the
  project folders and exact paths (`/tmp` is `/private/tmp`) into
  `(deny file-read* (subpath "…") (regex #"…"))`, placed after every allow rule
  (`denyReadSeatbeltRules`). A sandboxed command gets them in its profile; a command that is not
  sandboxed (Full access, an approved `dangerouslyDisableSandbox`) runs under the private-state guard
  profile with them added, also when the project turned the guard off. `cat .env` then fails with
  "Operation not permitted".
- **Merging.** A task's permission profile adds its entries to the project's; it never removes one.
  "Apply to project" keeps the project's entries.
- **Limits.** Linux (bubblewrap) does not apply them to shell commands, unsandboxed stdio MCP
  servers or language servers yet; file tools still refuse. Interactive terminals are not covered.
  On macOS, third-party stdio MCP servers (`specs/mcp-sandbox.md`) an …
