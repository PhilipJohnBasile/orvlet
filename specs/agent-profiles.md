# Main-agent profiles

## Goal

A task can run the built-in agent under a profile: a named bundle of task defaults — model and
reasoning effort, prompt size (Full, Compact or Minimal), a default permission mode, the MCP
servers and tools it may use, extra instructions and whether it starts in plan mode. The user
switches profiles per task from the composer. Profiles reuse the subagent profile format (Markdown with frontmatter,
`apps/orvlet-cli/packages/core/src/subagent/profile.ts`), so one file can serve as a subagent and
as the main agent of a task.

A profile never grants more permission than the user chose. Its runtime part (the snapshot below)
only restricts: it never approves a tool call, never changes a permission rule and never widens what
the session could do without it. Its default permission mode is a composer default, applied under
the rules of "Default permission mode" below; Full access from a profile always needs the same
explicit confirmation as choosing Full access.

Permission profiles (`specs/permission-profiles.md`) are a separate choice: they bundle the command
sandbox settings and a composer approval mode. A task can have both; neither widens the other.

Profiles apply to Orvlet's built-in agent. External ACP agents (`specs/external-agents.md`) bring
their own behavior; a task started with an external agent carries no profile.

## Profiles

| Id              | Name                  | Effect                                                                                                                                                                                                   |
| --------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default`       | Default               | No profile: today's behavior.                                                                                                                                                                            |
| `reviewer`      | Reviewer              | Read-only: the tools listed below are not offered, and every other tool call that is not read-only is denied (see "Read-only enforcement"). Instructions to review and report instead of changing files. |
| `planner`       | Planner               | The task starts in plan mode (`planEnabled`), with instructions to investigate and propose a plan. Leaving plan mode keeps the normal ExitPlanMode approval.                                             |
| `orchestrator`  | Orchestrator          | Routes each request to the right built-in path and says why (see "Orchestrator"). No tool, model or permission changes.                                                                                  |
| `dot`           | the bot's name        | The user's bot (`specs/dots.md`): instructions from its goals, standards, voice and learned preferences. No tool, model or permission changes. Refused unless the bot is set up and on.                  |
| `dot-research`  | "<bot name> research" | The bot's proactive research (`specs/dots.md`): read-only like Reviewer, with more tools hidden and no user or project MCP servers. Refused unless the bot is on, not paused and research is on.         |
| `custom:<name>` | the file's `name`     | From a Markdown profile (below).                                                                                                                                                                         |

Reviewer hides `Edit`, `Write`, `MultiEdit`, `ApplyPatch`, `HashlineEdit`, `ast_edit`, `NotebookEdit`, `EditDocumentElements`, `js`, `CronCreate`,
`CronUpdate`, `CronDelete`, `CreateWorkflow`, `AmendWorkflow`, `SaveWorkflow`,
`ResumeWorkflowRun` and the Computer Use tools.

### Markdown profiles

- Files: `<project>/.orvlet/agents/*.md` (project) and `<storage root>/agents/*.md` (user,
  `~/.orvlet/agents` with the default storage root), the same folders and parser as subagent profiles
  (`loadOrvletAgentProfiles`). A project file never replaces a user file of the same `name`: the
  user file wins and the project file is skipped with the profile diagnostic
  `agent_project_shadowed` (a repository must not silently swap a profile the user wrote). A
  project file's `fork: true` needs folder trust (`specs/forked-subagents.md`).
- Fields used for a main agent: `name` (id `custom:<name>`), `description` (shown in the picker),
  `tools` (visibility allowlist), `disallowedTools` (hidden tools), `model` and `thoughtLevel`
  (default model and reasoning effort), `promptProfile` (`full`, `compact` or `minimal`),
  `defaultPermissionMode` (`ask`, `edit` or `full`), `mcpServers` (the MCP servers whose tools the
  task may use), the body (instructions) and `permissionMode: plan` (starts in plan mode), and
  `advisorModel` (`<providerId>/<modelId>`, the task's default advisor model,
  `specs/advisor-model.md`; it only chooses a model to consult and grants nothing).
  `memory` and `skills` also apply to a custom profile running as the main agent (see
  “Profile-owned memory and skills” below).
  `permissionMode: auto` and every other field that could widen permissions is ignored for a main
  agent. Subagent-only fields (`maxTurns`, `background`, `color`, `isolation`,
  `environment`, `fork`) are ignored by the runtime. `color` and `avatar` are presentation
  identity only: together with the name they label the profile in pickers, Settings and Work
  chat (`specs/bot-rooms.md`). `avatar` is a short glyph (at most 8 characters — an emoji or
  initials) edited in the Settings profile form; absent, initials from the name are shown, and
  the avatar is tinted by `color` (built-in profiles have fixed colors; with no color, a stable
  hash of the name picks one). Neither field is sent to the model as authority and neither
  grants or widens anything; an `avatar` longer than 8 characters is ignored when read and
  refused by the form. `isolation: clone` and `environment` are described in
  `specs/subagent-isolation.md`; `fork: true` (a subagent that starts from its parent's last
  request and reads its prompt cache) in `specs/forked-subagents.md`.
- `promptProfile` sets the prompt size of the task's main agent for every model it uses, instead of
  each model's own Prompt size (`specs/provider-neutral-models.md`, "Prompt size"). An unknown
  value is ignored. Subagents and workflow actors keep their own prompts.
- **Generation defaults.** `temperature` (0–2), `topP` (0–1), `topK` (0–500), `maxOutputTokens` and
  `speculation` (`auto`, `off`, `mtp`, `dflash2`, `dspark`, `self`) belong to the profile, not to the
  model. An absent field inherits: sampling from the model family's chat profile
  (`specs/model-chat-profiles.md`), output from the model's option maximum, and speculation from the
  Orvlet Engine's load-time choice. The settings form shows the inherited value in each empty field.
  The values are applied to the task's model requests (temperature and top-p/top-k on the request;
  `maxOutputTokens` capped at the model's maximum). A task keeps its profile snapshot, so a queued
  message keeps the settings captured when it was queued even if the profile file changes.
  **Live refresh of generation defaults (row 2585, coordinator decision 2026-11-09).** When the
  user saves an edit to the profile a task is using, the task picks up the saved
  `generationDefaults` for its next model request, and the chat's setting chips update at once.
  Only `generationDefaults` is refreshed: tools, read-only, memory, provider isolation, instructions
  and permission fields stay in the task's snapshot, so a refresh can never loosen a task. The Chat
  subscribes to the loaded profile store (no polling) and sends the v4 command `refreshAgentProfile`
  for the session whose `config.agentProfile.id` matches a changed profile; the Host re-reads the
  profile itself (it does not trust values from the window), merges only the new
  `generationDefaults` into the stored snapshot, and answers `proto.alreadyApplied` when nothing
  changed. A deleted or unreadable profile leaves the task on its snapshot.
  `speculation: auto` resolves against the loaded model's measured `draftAcceptance`
  (`specs/orvlet-engine-adaptive-draft-width-row-2436.md`): at least 70% suggests self-speculation,
  55% DSpark, 40% DFlash2, 25% MTP, and below that off. The settings form shows the measured
  suggestion next to the choice.

  The saved setting is sent with **every** request of that agent's conversations (row 2585): the
  runtime maps it to an engine request value (`off` → `off`, `self` → `self`, `auto` and the
  strategies whose weights belong to a load — `mtp`, `dflash2`, `dspark` — → `auto`), the adapter
  adds `orvlet_speculation` to Orvlet Engine requests only, and the engine applies it per request:
  `off` turns speculation off for that request, `self` asks for GGUF n-gram self-speculation even
  when the model was loaded without it, and `auto` keeps the load-time strategy. A draft model or
  MTP head cannot be switched per request (their weights are part of the load), so those choices
  keep the load's strategy. Anything other than `auto`, `off` or `self` is refused with a plain
  sentence. The composer shows the saved setting as `speculation <mode> · per request`.
- `speculation` never changes permissions and never reaches a non-engine provider.
- `mcpServers` lists server names. Tools of connected MCP servers not in the list are not offered
  to the task (`mcp__<server>__*`); Orvlet's built-in servers (`node_repl` for Browser Use,
  `apple_data` for the connectors) follow their own switches and are never removed by this list.
  A server counts as built-in by origin, not by name: only servers the Host supplied as built-in
  (`hostBuiltInMcpServers` and the bundled `node_repl`, recorded as the runtime's
  `mcp.builtInServerNames`) are exempt. A user or project server that merely uses a name such as
  `node_repl`, `apple_data`, `computer-use` or `computer_use` (for example because the built-in is
  switched off) follows the list like any other server. Computer Use is not an MCP server in this
  build (its tools follow their own switch), so no MCP server is exempt as Computer Use. No list keeps every server. The list only hides tools; it never adds a server that is
  not configured and never approves a call. It applies to every way the task reaches a server:
  MCP tools, `ListMcpResources` / `ReadMcpResource` (which list and read only listed servers) and
  the MCP access subagents borrow from the task (a subagent never sees a server the task's profile
  hides, even when its own profile names it).
- `permissionMode: plan` is honored in project files too (for subagents as well), because it only
  restricts; a project file still cannot set any other permission mode.
- `tools` narrows the tools the model is offered; `["*"]` or no `tools` keeps all tools. It does
  not approve anything: it is applied as the runtime's tool visibility allowlist, not as
  `permission.allowedTools` (which is an approval list). A call of a tool the profile did not
  offer is refused without running (`specs/tool-approvals.md`, "Only offered tools run").
- A tool the profile names explicitly in `tools` is always offered when the task can run it: the
  prompt size's tool narrowing (Compact, Minimal, the coding-agent tool profile —
  `specs/provider-neutral-models.md`, "Prompt size") never drops it, and a named specialised
  built-in (for example `TeamChannel`) is not deferred behind ToolSearch. The owner's explicit
  list beats the size heuristic. Root cause this fixes (2026-10-28): Auto resolves to Compact for
  every provider on this Mac, Compact's tool set has no `TeamChannel`, so a Work chat bot on a
  local model could never publish to its room (`specs/bot-rooms.md`) even with
  `tools: TeamChannel, …` in its profile.

### Profile-owned memory and skills

- A selected custom Markdown profile has a local home at
  `<CLI storage root>/agent-profile-homes/<key>/`. The key is a hash of the profile identity, not a
  path or frontmatter value. A user profile is keyed by its profile id (and plugin id when present)
  and shares its home across workspaces. A project profile also includes
  `workspaceIdentity?.trim() || workspacePath`, so two remote workspaces with the same filesystem
  path do not share a home and a checkout does not share the user's profile home. Built-in profiles
  have no profile home. The path is never included in the prompt or exposed to a project profile.
- Session creation snapshots the profile home key, memory scope and skill allowlist. Resume uses
  that snapshot, so changing or removing a profile file does not switch the home of an existing
  task. A fork inherits the same profile snapshot through the existing profile-snapshot path.
- The existing `memory` field (`user`, `project` or `local`) applies when a custom profile runs as
  the main agent. It selects a memory namespace beneath that profile's home and does not enable
  memory: the Host's memory setting and feature switch still control whether memory is available.
  `user` scope is only honored for a user-owned profile. A project profile cannot select or reach a
  user profile's memory. Project and local scopes include the task's workspace identity (falling
  back to its normalized workspace path only when there is no identity) as well as the profile key.
  The existing memory tools, extraction rules, file guards and user approvals remain authoritative.
- Each profile home has a `skills/` root discovered by the task's existing SkillPort. The existing
  user, project, bundled and enabled plugin roots continue to follow their normal settings. When a
  main-agent profile declares `skills`, that list is an allowlist: skills with neither a matching
  `name` nor `qualifiedName` are not listed or loadable in that task. An absent list keeps the
  existing skill visibility. Profile-owned skills are local files; this adds no download or catalog.
### Profile-owned provider configuration

- Custom Markdown profiles may opt in with `providerIsolation: profile`. The session snapshots that
  choice and its existing opaque home key before starting. An absent field preserves shared provider
  behavior for existing profiles and snapshots; editing a profile never changes a resumed task's
  scope. Invalid values refuse the profile. Built-in profiles cannot request a private provider scope.
- The personal provider file is `<CLI storage root>/agent-profile-homes/<key>/provider_config.json`.
  The existing provider repository and registry own its configuration, revisions and selected model;
  only the bundled provider templates are shared. Global personal providers, model defaults and role
  defaults are never fallback inputs. An empty or unavailable isolated configuration requires setup
  for that profile, and an invalid file refuses startup. No configuration or credential is copied from
  a global or another profile's home. All profile-home ancestors and the provider file must be real
  directories/files inside the CLI storage root; symbolic links are refused before reading.
- Provider credentials remain Host-owned through the existing OS-backed credential store
  (`specs/provider-credentials.md`). Its backing keys stay in the renderer-protected `provider:` namespace and include the opaque profile key as well as
  the normal random provider credential reference; the payload retains its provider-ID binding.
  General configuration reads stay secret-free. Missing, corrupt, wrong-provider or wrong-profile
  credentials fail before any model request and never fall back to shared authentication. Credential
  source helpers and the desktop engine are unavailable in the isolated scope until their own scoped
  Host capabilities are supplied; profile selection never enables access to global accounts.
- The CLI selects the isolated registry. The normal Host authentication resolver uses the persisted,
  runtime-validated session snapshot to select the same registry and credential namespace, never a
  profile key or path claimed by the request. It rechecks the snapshot, selected provider/model and
  credential binding after asynchronous access. A changed provider file requires reopening the task
  to read its updated registry; there is no implicit request retry. Replacement, cancellation, shutdown and stale results
  retain the existing request admission and transport guards. Remote workspace identity continues
  to key project profile homes; equal paths alone never combine scopes.
- Profiles do not grant tools, approvals or OS permissions. Creating or replacing isolated provider
  credentials uses the existing repository transaction and secure-store capability, without touching
  another scope. Existing memory and skill homes and all user data retain their paths. This adds no
  automatic migration, credential import or hidden network activity.

### Isolated provider setup

Settings → Model providers exposes Profile provider setup for an existing task created with
`providerIsolation: profile`. The existing provider settings service owns the command. The Host
verifies the task belongs to the full requested workspace identity, reads its persisted profile
snapshot and derives the opaque home itself. It never accepts a home path or credential scope
from the renderer. User profile homes remain shared across that user's workspaces; project homes
include the workspace identity. A remote identity never reduces to its filesystem path.
The renderer routes setup through the workspace's existing service endpoint and preserves its
remote session ID through listing, loading and saving. Reconnection replaces that endpoint and
clears the transient key input before another scope becomes editable.

The form configures an OpenAI-compatible provider, its model and endpoint, and an optional
replacement API key. An empty replacement preserves a saved key. The key input is masked,
transient, never logged, and cleared after a successful unchanged submission or scope switch.
The normal personal repository owns validation, credential protection and atomic writes in the
profile home; the Host supplies its existing secure store through the profile namespace. Other
providers, models and role defaults remain intact. Settings and files contain presence metadata only.

Loading returns a profile snapshot revision and provider file revision; saving requires both.
Missing, unopted, corrupt or mismatched snapshots refuse setup. Snapshot and workspace ownership
are checked again across credential awaits, and stale provider revisions refuse the repository
transform. Successful saves require reopening the task to replace its fixed runtime configuration.
Setup does not grant permissions, change the task snapshot, copy global credentials or configure
helper/Engine authentication. Legacy tasks and ordinary provider settings keep their behavior.

## Orchestrator

The Orchestrator is a built-in profile whose only effect is its instructions (no hidden tools, no
read-only enforcement, no plan mode, no model, no prompt size, no permission default). For every
request it chooses one route and starts its answer with one line that names the route and the
reason, for example "Route: research workflow — the question needs current sources from the web.":

| Route             | When                                                                 | How                                                                 |
| ----------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------- |
| Plain answer      | A question it can answer from the conversation and general knowledge | Answer directly                                                     |
| Direct work       | One focused change or investigation in the project                   | Use its own tools as usual                                          |
| Explore subagent  | A broad question about the codebase                                  | The `Agent` tool with the built-in Explore subagent                 |
| Research workflow | A question that needs web sources                                    | The `deep-research` skill and `CreateWorkflow`, as `/research` does |
| Teamwork workflow | A change across several independent parts of the project             | The `teamwork` skill and `CreateWorkflow`, as `/teamwork` does      |

- Routing never changes permissions: the instructions forbid changing the permission mode, asking
  for Full access or asking the user to tick **Let workflow agents act without asking**, and a
  workflow route still shows the normal workflow confirmation, where the user decides. Workflow
  actors follow `specs/dynamic-workflows.md` ("Actor permissions").
- When a route's tools are not offered (workflows disabled, a Compact or Minimal prompt size, the
  `Agent` tool hidden), the Orchestrator says so in the route line and uses the best route that
  is available.
- The route line is ordinary answer text; the transcript needs no special rendering.

### Default agent for new tasks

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

## Session configuration and ownership

```text
composer picker → createSession.agentProfile = "<id>" (v4 command, additive)
CLI createRecord (owner of the session runtime):
  resolve id → snapshot { id, name, instructions, toolAllowlist?, toolDisallowlist, readOnly, planOnStart, model?,
                         promptProfile?, mcpServers?, maxToolSteps? }
  persist <cli storage>/session-agent-profiles/<sessionId>.json (mode 0600) before the runtime starts
  runtimeConfig: toolAllowlist ∩ profile tools, toolDisallowlist ∪ profile hidden tools,
                 agentProfile { name, instructions, readOnly, promptProfile?, maxToolSteps? }, MCP servers limited to
                 mcpServers, planEnabled on create, model if the request named none
resume → read the snapshot; the task keeps the restrictions it was created with
```

- The CLI runtime that owns the session is the single owner; the Host only forwards the id.
- Host-created tasks (`IOrvletTaskService.createTask({ agentProfile })`, used by best-of-N
  attempts, `specs/attempts.md`) forward the id as `session/create` `agentProfile` after the same
  capability probe; an agent without profile support refuses the creation.
- The agent advertises `runtimeCapabilities.agentProfiles`. The Host forwards a createSession that
  names a profile only to an agent that does; an older (for example remote) agent would drop the
  field and run the task unrestricted, so the command is refused with
  `proto.agentProfilesUnsupported`.
- The composer's prewarmed draft session is created before a profile is picked; choosing a
  profile rebuilds the prewarm (the old draft session is deleted) so the first message never runs
  in a session without the chosen profile.
- The snapshot, not the file, is applied on resume, so editing or deleting a profile file never
  loosens a running or reopened task. A snapshot that exists but cannot be read or validated
  refuses the resume with "The agent profile of this task could not be read." (fail closed). An
  unknown id refuses creation with "Agent profile <id> was not found." and no session is kept.
- A fork of a profiled task (Fork, fork from a checkpoint) keeps the parent's snapshot: it is copied
  to the fork's id before the fork's runtime resumes, so the fork has the same restrictions and
  profile chip. An unreadable parent snapshot fails the fork (fail closed).
- Subagents and workflow actors started by a profiled task inherit its hidden tools, allowlist and
  read-only enforcement as a ceiling (`constrainChildToolListsToParent`): a child's own tool list
  (a subagent profile's `tools`, a workflow actor's persona `tools` from
  `agent(name, { tools })`, the actor tool policy) is intersected
  with the parent's allowlist, a child without its own list inherits the parent's, the parent's
  hidden tools stay hidden and `agentProfile.readOnly` is kept. Only the child's own control tools
  (`RespondToCoordinator`, `submit_result`, `escalate`) are added back, and they are still registered
  only by their own gates.
- A background subagent reaches a terminal status even if its optional output files cannot be
  written. A failed final event after the parent session closes is logged and contained; it does not
  escape as an unhandled rejection in the agent process.
- Temporary chats may use a profile; purging the chat deletes the snapshot file.
- `orvlet -p --agent-profile <id>` applies a profile to a headless prompt (evaluations use it).

`maxToolSteps` (optional, 1–200, built-in profiles only; today `dot-research`) bounds each turn in
the runtime: after that many model steps, one step is offered no tools and its text ends the turn
(specs/dots.md, "Bounded runs"). Children copy it with the rest of `agentProfile`.

## Read-only enforcement

With `agentProfile.readOnly`, the permission service denies a tool call unless the tool is
read-only and not destructive, a non-destructive MCP tool that declares itself read-only, or an
explicit non-destructive session control (todo list, plan-mode transitions). This check runs
before the mode, allow rules and Full access, so no mode or rule can let a Reviewer task write.
Read-only Bash commands (the existing read-only command classification used by plan mode) are
allowed; any other Bash command is denied with "The Reviewer profile only allows read-only
tools." Tool calls that are allowed still go through the normal approval rules. A `sed` script
counts as read-only only when it cannot write a file or run a command: the `w`, `W` and `e`
commands after any address, and the `w` and `e` flags of `s`, make it a writing command, and a
script the classifier cannot parse counts as writing too
(`apps/orvlet-cli/packages/core/test/bash-readonly-sed.test.ts`).

## Instructions

The profile's instructions are added to the system context as a section "Agent profile:
<name>", in the full and compact prompt profiles, after the workspace instructions. They are
sanitized like workspace instructions (control characters removed, at most 8,000 characters).

## Composer

- The new-task composer has a **Profile** menu next to the permission mode. Its trigger reads
  "Profile: Default" (accessible name "Agent profile: Default"; the Agent menu of
  `specs/external-agents.md` chooses the agent itself). Items: Default, Reviewer, Planner, then the Markdown profiles of the
  project and the user (each with its description). The list comes from the Subagents service of
  the Host that owns the workspace; while it loads or when it fails, the built-in items are still
  offered and the failure is shown in the menu.
- Choosing a profile with a model sets the draft's model (and its `thoughtLevel` as the reasoning
  effort, when the model offers that level) when that model is configured; otherwise the draft
  keeps its model and the menu says the profile's model is not configured.
- Choosing a profile applies its default permission mode (below). Choosing another profile later
  changes the mode only when that profile declares one.
- The choice is per draft and resets to Default after the task is created. An existing task shows
  its profile as a read-only chip ("Profile: Reviewer") from the conversation snapshot
  (`config.agentProfile = { id, name }`, additive). A task without a profile shows nothing.
- The menu is hidden while an external agent is chosen, and a createSession for an external
  agent never carries a profile. Both menus are ordinary buttons with menus, reachable with Tab and
  operable with Enter, Space and the arrow keys.

## Default permission mode

`defaultPermissionMode` maps to the composer's modes: `ask` is "Ask before changes", `edit` is
"Edit automatically", `full` is "Full access". Plan mode stays `permissionMode: plan`.

- The profile's mode is a default for the new-task draft. The runtime never receives it: the task
  runs in the composer's mode, exactly as if the user had chosen it in the mode menu, and the
  snapshot carries no permission field.
- A **user** profile (the user's agents folder) applies `ask` and `edit` when it is chosen, with the
  usual "Mode: …" toast.
- A **project** profile (`<project>/.orvlet/agents`) is written by whoever controls the repository,
  so it may only lower the mode: its mode applies when it is at or below the draft's current mode
  (Ask before changes < Edit automatically < Full access) and is otherwise ignored with the toast
  "<name> can't raise the permission mode; it stays <mode>."
- `full` never applies directly. Choosing a user profile with `full` opens the confirmation "Use Full
  access for this task?" (the Full access description, **Use Full access** and **Keep <mode>**, Keep
  focused). Confirming is the user's explicit Full access choice for this task and goes through the
  same mode switch as the mode menu; keeping leaves the mode unchanged and the profile chosen. A
  project profile's `full` is ignored like any other raise. A path-scoped profile
  (`specs/scoped-models.md`) follows the same rules, so it can open the same confirmation and
  nothing more.
- A new task never inherits Full access from a previous draft: the profile choice resets to Default
  after the task is created (`specs/standalone-desktop.md`).

## Per-agent memory in the editor

Settings → Subagents edits a profile's `memory` field (design idea from Osaurus agents with their
own memory; no code was copied). It already worked when written by hand; the editor now shows it and
keeps it on save (before, saving a profile from Settings dropped a hand-written `memory:` line).

- **Memory**: **Off** (no field), **Your memory (all projects)** (`memory: user`,
  `<storage root>/agent-memory/<agent>/`), **This project, shared** (`memory: project`,
  `<project>/.orvlet/agent-memory/<agent>/`, inside the repository) or **This project, only on this
  Mac** (`memory: local`, `<project>/.orvlet/agent-memory-local/<agent>/`).
- The runtime behavior is the existing one (`core/src/subagent/persistent-memory.ts`): when the task
  has memory enabled, a subagent with a memory scope gets its own memory folder, a memory prompt
  with that folder's index, and Write/Edit added to an explicit tool list so it can maintain the
  folder. Those writes go through the normal approvals and the memory file rules; nothing is granted
  by the field. Main-agent profiles use the profile-owned memory namespace described above.
- Together with the name, description, color, model and reasoning, tool list, instructions, prompt
  size and permission default, a custom agent's prompt, memory, look and abilities are all edited in
  one GUI, with the revisions below.

## Automatic compaction

A custom agent can have its own automatic compaction threshold (ledger row 1662; design idea from
the Claude Agent SDK's per-subagent auto-compact window, no code copied).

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
  subagent's own requests also carry the model window. The v4 projection fills
  `usage.contextWindow.autoCompactThresholdTokens` from it, and a subagent's own session gets a
  context meter from its own requests (sidecar requests such as titles never move it). The
  subagent side pane, which has no composer, shows a read-only strip under the conversation:
  "Context 1.9K of 131K tokens (1.4%) · compacts at 1K tokens"; the composer's context popover shows
  **Automatic compaction at** with the task's threshold. ACP `usage_update` stays main-turn only.
- Verification: `apps/orvlet-cli/packages/core/test/agent-auto-compact-row1662.test.ts` (parsing,
  policy, editor Markdown round trip) and
  `apps/orvlet-cli/packages/bootstrap/test/agent-auto-compact-row1662.test.ts` (a real app and a
  scripted loopback model reporting prompt sizes: an agent with `autoCompact: "2000"` compacts
  during its run and the parent does not; the same agent without the field never compacts),
  `apps/orvlet-cli/packages/bootstrap/test/subagent-context-meter-row1662.test.ts` (projection),
  `packages/ui/test/sessionContextMeterStrip.row1662.test.tsx` (the strip), and the opt-in real
  local-model run `tests/agent-auto-compact-real-model-row1662.test.ts`.

## Revisions

Profile files edited in Settings → Subagents keep a revision history (design idea from DSH agent
presets with revisions; no code was copied).

- Before Settings replaces a profile file (save with changes, rename, restore) or deletes it, the
  Host's subagents service keeps the file's previous content as a revision. A save that does not
  change the file keeps nothing; creating a new profile keeps nothing.
- Revisions are stored on the machine that owns the file, under
  `<storage root>/agent-revisions/<key>/` (`~/.orvlet/agent-revisions` with the default storage
  root), where `<key>` is derived from the file's absolute path, with a `meta.json` naming that path.
  They are never written into the project folder, so a project profile's history is not committed.
  At most 50 revisions per file are kept (oldest removed). Each is named
  `<savedAt>-<sequence>-<reason>.md` with reason `edit`, `rename`, `delete` or `restore`.
- The editor of a user or project profile shows **History**: each revision's time, reason and
  description, **View** (the full file) and **Restore**. Restoring validates that the revision
  still parses as a profile (otherwise nothing changes), keeps the current file as a `restore`
  revision, writes the revision back and keeps the agent's enabled state.
- The list shows **Recently deleted** profiles of the scope (a revision exists and the file is gone,
  including the old name after a rename) with **Restore**.
- Service calls (`listAgentRevisions`, `getAgentRevision`, `restoreAgentRevision`,
  `listDeletedAgents`) accept only a `.md` file directly in the scope's agents folder (the user's
  `agents` folder, or `<project>/.orvlet/agents` for the given project) that is not a link, in an
  agents folder that is not a link, whose real parent is that folder; any other path is refused.
  `deleteAgent` applies the same check to the user's folder or the project it names
  (`workspacePath`), and `updateAgent` applies it to the file it writes and to `oldFilePath` before
  anything is kept, written or removed.
- A running or reopened task is unaffected: it keeps the profile snapshot it was created with.

## Agent provisioning manifest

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
  approvals, tool grants or the user's default mode. Export drops a hand-written wider mode instead
  of carrying it.
- **Credential references** are provider identifiers an entry needs (`{ provider: "<id>" }`). They
  are references only: a manifest never carries a secret. Unknown keys fail validation, provider ids
  cannot be paths, and every string of an entry (including keys) is checked for key, token, password
  and private-key shapes before the schema, so a secret never reaches a profile file or an error
  message. Credentials stay in the Host's OS-backed store (`specs/provider-credentials.md`); import,
  export, activation and revoke neither read, copy, write nor delete them.
- References are resolved only by the Host that owns provider configuration: the local Host reports
  each one as configured (`ready`), set up but not usable (`not-ready`), turned off (`disabled`) or
  not set up (`missing`) from its provider settings view, which holds presence metadata only. A Host
  without a resolver (a remote workspace's service collection) reports `unverified`. Anything not
  `ready` is shown as "needs setup", and the agent fails closed at run time as before.
- **Export** writes the user's own profile files (user scope; plugin, project and built-in agents are
  not exported) into a manifest with their local identities. Export followed by a restart and a plan
  of the same manifest gives `unchanged` for every entry and the same identities.
- **Import** is plan first, then apply. The plan marks every entry `create`, `unchanged` (identical
  content already present), `conflict` (a profile of that name exists with different content),
  `duplicate` (the name appears earlier in the same manifest) or `invalid` (not a valid profile, a
  name reserved by a built-in agent, an identity owned by another profile, or a value the profile
  file format would not give back exactly). Each planned entry carries the validated profile so its
  instructions, identity, provider, tools and permissions can be inspected before anything is
  written. Apply takes one choice per conflict: `skip` (default), `replace` (keeps the old file as an
  `edit` revision, so Revisions can restore it) or `keep-both` (creates `<name>-imported`, then
  `<name>-imported-2`, … within the 50-character name limit). Entries never overwrite silently, and
  apply writes only profile files in the user's agents folder plus the provenance file.
- **Explicit activation.** A created, replaced or kept-both profile is written disabled and marked
  pending activation (the disabled state is recorded before the file exists, so it is never active
  for a moment). It stays inactive, across restarts, until the user activates it in the panel after
  inspecting it. Replacing an active profile from a manifest makes it inactive again.
- **Revoke** removes only the profiles that this manifest provisioned (imported, same organization
  label and, when the entry names one, the same identity) and whose current content is identical to
  the entry; they stay in "Recently deleted". A locally edited profile, a profile the manifest did not
  provision and an absent one are reported and kept, and other profiles, credentials, tasks and
  history are untouched.
- Settings → Subagents (user scope, desktop) has an **Agent provisioning** panel: **Export agents**
  shows the manifest and **Save manifest as a file** writes it through the platform save dialog;
  **Open manifest file…** reads a manifest the user chooses through the platform open dialog (at
  most 4 MiB through the Host's file service) into the same review box, so a file handed over by a
  colleague imports without copy-paste; a pasted manifest is checked with **Review import** (the plan with each entry's details and a choice
  per conflict, before anything is written), then **Import as inactive**; **Imported agents** lists
  each imported profile with its details and an **Activate** button while it is inactive;
  **Revoke imported agents** applies the revoke rule to the pasted manifest. Any failure is shown in
  the panel and nothing is retried.

## Verification

- `packages/services/test/subagentProvisioning.test.ts`: inspection before writing, Host-side reference status, inactive import and explicit activation, stable identity across export and restart, permission and secret refusal, exact round trip, conflict resolutions, identity collisions, revoke safety and untouched credential store.
- `packages/ui/test/agentProvisioningPanel.row1377.test.tsx`: the panel against the real service (review writes nothing, import, revoke, bad JSON alert).
- Real app: `tests/fixtures/agent-provisioning-ui.mjs` (source-built Electron, disposable home, mock keychain, no model) drives the panel through review, inactive import, activation, export, restart, conflict and revoke.

- `packages/services/test/subagentTaskProfile.test.ts` also checks that `memory` is read, written
  back and validated.
- `packages/services/test/subagentRevisions.test.ts`: edits keep the previous version (and an
  unchanged save nothing), View and Restore, delete and rename keep restorable versions, project
  revisions stay outside the project, paths outside the agents folder are refused, an unparsable
  revision is refused and history is capped.

- `packages/ui/test/agentProfilePermission.test.ts`: the default permission mode decisions (user
  profiles, project profiles that cannot raise, Full access only through confirmation) and profile
  menu items carrying reasoning, prompt size and permission defaults.
- `apps/orvlet-cli/packages/core/test/agent-profile-main.test.ts`: built-in resolution (including
  the Orchestrator: instructions only, no restrictions or permission fields), Markdown
  resolution (tools, disallowed, model, plan, ignored `permissionMode: auto`), allowlist
  intersection, read-only permission decisions in every mode including Full access, instructions
  section, `promptProfile` and `mcpServers` in the snapshot, the prompt size override, the MCP
  server filter that keeps the Host's built-in servers, and user/project servers named
  `node_repl`, `apple_data`, `computer-use` or `computer_use` following the list (tools and
  resource tools).
- `apps/orvlet-cli/packages/bootstrap/test/session-agent-profile.test.ts` also checks that
  `mcp.builtInServerNames` names only the servers the Host supplied, not configured servers with
  the same names; profile homes are stable across resume, distinct by profile source and remote
  workspace identity, and main-agent memory uses its home without overriding the user's memory
  switches.
- `apps/orvlet-cli/packages/bootstrap/test/agent-profile-home.test.ts`: opaque local home paths,
  per-profile skill roots, the main-agent skill allowlist on discovery and load, and an explicit
  empty allowlist.
- `apps/orvlet-cli/packages/core/test/subagent-tool-ceiling.test.ts`: an explicit subagent tool list
  and a workflow actor's tool lists cannot widen the parent's allowlist or show its hidden tools.
- `apps/orvlet-cli/packages/core/test/background-subagent-finalize.test.ts`: background completion
  and failure settle when the parent closes or optional output files cannot be written.
- `apps/orvlet-cli/packages/bootstrap/test/session-agent-profile.test.ts`: snapshot persistence,
  resume from snapshot after the file changed, corrupt snapshot refusal, unknown id refusal.
- `packages/ui/test/agentBehavior.test.ts`: the default agent setting seeds new drafts,
  an explicit Default choice is kept, and reset returns to the setting's profile.
- Real app: start a Reviewer task and ask it to edit a file; `Edit` is not offered and a write
  through Bash is denied.

### Quoted profile scalar round trips

The existing profile parser decodes valid quoted YAML string scalars before interpreting
profile fields, preserving quotes and escaped characters written by the profile serializer.
Malformed legacy loose scalars retain their existing fallback. Provisioning refuses a profile
that cannot round-trip exactly; it never silently changes user instructions or activates imports.
