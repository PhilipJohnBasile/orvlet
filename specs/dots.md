# Bot: a named personal agent

## Product name and compatibility (2026-10-07)

The feature's English product name is **Bot**. Settings, the default-agent picker, setup,
activity, feedback controls, availability errors and API descriptions use Bot/bot. User-chosen
agent names remain verbatim, including a name that happens to be "Dot". Existing conversations
and recorded profile snapshots are not rewritten.

This is a presentation rename. The Local Host remains the sole settings writer; the existing
service, hooks, profile resolution and automation routes retain their ownership and approval
boundaries. Keep the compatibility identifiers `dot`, `dot-research`, `agent:dot`,
`agent:dot-research`, the `dots` RPC channel, `dot.json`, the research workspace path and existing
API/configuration keys. No data migration, preference reset, new schedule or duplicate profile is
created. Source filenames, translation keys and test selectors also remain stable. Historical
third-party references keep the original product names.

Status: in progress. The primary bot, its profiles, read-only proactive research and the
Activity section are built; the other capabilities below link to existing features or stay open.

## Goal

A **bot** is one named, personal agent the user sets up once: its name, the user's goals, the
standards and voice it should keep, and preferences it learned from the user's feedback. Tasks
the user starts with the bot use all of that. Optionally, the bot does **proactive research** in
the background, on a schedule, with read-only tools only, and reports what it found.

Reference: OpenAI Dots (https://openai.com/index/introducing-dots/, read 2026-09-30). No code or
text was copied. OpenAI's dots run on a hosted service with their own cloud computer; Orvlet's bot
runs only on the user's Mac, through the user's configured providers, while Orvlet is running.

## Non-goals and hard limits

- No hosted service, account, relay or vendor endpoint. Nothing runs while Orvlet is closed, except
  on a machine of the user's own where the user runs `orvlet serve` with the bot's schedule on
  ("Always on", below).
- Off by default. Without a saved and enabled bot, no bot profile resolves, no research runs and
  nothing is sent to any model.
- A bot never widens permissions. Its tasks run under the same modes, rules, approval reviewer,
  secret-file prompts and Full access confirmation as any task (`specs/tool-approvals.md`,
  `specs/approval-reviewer.md`, `specs/standalone-desktop.md`).
- Proactive research is read-only **by construction**: the runtime denies every tool call that is
  not read-only (below). The prompt is not the safety boundary.
- Specialist bots for organizations: the portable, local part is the agent provisioning manifest
  (`specs/agent-profiles.md`, "Agent provisioning manifest"): named profiles with credential
  references that a user reviews and applies. IT-provisioned hardware and Microsoft Agent 365 need
  an organization directory and device management service and remain out of scope.

## Settings file and ownership

- The bot lives in one user-level file on the machine that runs the agent:
  `~/.orvlet/cli/dot.json` (`DOT_SETTINGS_PATH_SEGMENTS`, next to `approval-reviewer.json`),
  validated by `packages/shared/src/dots.ts` (`dotSettingsSchema`, version 1).
- **Writer:** the window's Local Host, through `IDotService` (`packages/services/src/dots`, RPC
  channel `dots`). Writes are atomic (temporary file and rename) and serialized per Host. A file
  that exists but cannot be read or validated is never overwritten: the service reports the error
  and the user fixes or removes the file.
- **Reader:** the agent runtime reads the file when it creates a session with a bot profile
  (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/session-agent-profile.ts`). The
  resolved profile is kept as the session's profile snapshot, so a later edit of the bot never
  loosens a running or reopened task (`specs/agent-profiles.md`).
- **Schedule owner:** proactive research is an ordinary automation in `tasks-index.sqlite`, owned
  by `AutomationService` and claimed by the cron scheduler utility process
  (`specs/scheduled-tasks.md`). The bot file records only its id (`research.automationId`).
- The UI (Settings → **Bot**) reads and writes through `useDot`, never the file.

Fields:

| Field | Meaning |
| --- | --- |
| `enabled` | The bot is on. Default off. |
| `name` | 1–40 characters, the bot's name. |
| `about` | Standards and voice, at most 2,000 characters. |
| `goals` | At most 20 goals, each at most 500 characters and 2,000 characters together. |
| `preferences` | At most 50 preferences learned from feedback, each at most 500 characters, with the time it was added. Only the newest that fit in 1,500 characters are used (below). |
| `paused` | Pause: research runs are held and refused (below). |
| `research.enabled` | Proactive research is on. Default off. |
| `research.intervalHours` | 1–168 hours between research runs, default 24. |
| `research.allowWeb` | Research may use WebSearch and WebFetch. Default off. |
| `research.allowPersonalData` | Research may read your other tasks (`SearchSessions`, `ReadSessionContext`, `app_list_tasks`, `app_get_settings`, `app_storage_usage`) and the Apple connectors (`apple_data`). Default off; absent means off. |
| `research.idleMinutes` | Minutes without keyboard or mouse input before a scheduled research run starts, 0–120; absent means 5; 0 waits only for running tasks ("Only while you are away"). Not shown in Settings yet. |
| `research.automationId` | The research automation, written by the service. |

## Instructions and their size

Profile instructions are capped at 8,000 characters (`MAIN_AGENT_PROFILE_INSTRUCTIONS_MAX_CHARS`).
The bot's instructions never reach that cap by truncation:

- `planDotInstructions` builds them in this order: the fixed safety guidance (ask before anything
  that affects accounts, sends messages or shares information; never handle passwords), for
  research the research notice (read-only tools only, no questions during the run), then the name,
  goals, standards and voice, and last the preferences, newest first.
- The inputs are capped by the schema so the fixed text, name, goals (2,000 characters together)
  and standards and voice (2,000) always fit. Settings shows the characters left for goals and for
  standards and voice, and refuses to save over the limit.
- Preferences use at most 1,500 characters. When the newest ones do not all fit, the oldest are left
  out, the instructions end with "N older preferences are not used." and Settings shows which ones
  are not used. Nothing else is ever dropped.
- `resolveDotProfileSnapshot` refuses (no session is kept) if the built text is still over the cap,
  instead of cutting it.

## Profiles

Two built-in main-agent profile ids (`packages/shared/src/agent-profiles.ts`):

- `dot`: the bot itself. Instructions name the bot and list its goals, standards and voice and the
  learned preferences, and tell it to report progress, questions and decisions plainly and to ask
  before anything that affects accounts, sends messages or shares information. It hides no tools
  and is not read-only: its tasks follow the mode the user chose.
- `dot-research`: proactive research. Read-only (`readOnly: true`), with these tools not offered:
  every Reviewer-hidden tool (edits, writes, `js`, schedules, workflow creation and every Computer
  Use tool) plus `AskUserQuestion`, `RequestPermissions`, `SendMessage`, the team tools,
  `TerminalStart`, `TerminalWrite`, `TerminalRead`, `UserTerminalRead`, `PluginManager`,
  `GenerateImage`, `CreateDocument`, `EditDocumentElements`, the memory write tools, `RunCode`, `SaveRoutine`, `RunRoutine`,
  `IosSimulator`, `AndroidEmulator`, `ChronicleSearch`, `security_baseline`, `security_finding`,
  `security_validate`, `security_review`, `ContextRewind`,
  `mcp__node_repl__js`, and **every Orvlet app-control tool** (`APP_CONTROL_TOOL_NAMES`, derived
  from the registry so a tool added later is hidden too): task, worker and message tools
  (`app_start_worker`, `app_message_worker`, `app_message_task`, `app_resolve_pending_message`,
  `app_wait_task_idle`, …), view and settings tools and the feedback-report draft; unless
  `research.allowWeb` is on, `WebSearch` and `WebFetch`; unless `research.allowPersonalData` is on,
  `SearchSessions`, `ReadSessionContext`, `app_list_tasks`, `app_get_settings` and
  `app_storage_usage` (the only app-control tools research can ever be offered). `mcpServers` is
  empty, so no user or project MCP server's tools are offered.
  The hand-written list once named only the app-control tools that existed when it was written; a
  real Full-profile research run (2026-10-06) was still offered the later worker, task-message and
  feedback-report tools. The permission gate below denied their calls, but they must not be offered.
  The profile also hides built-in servers (`hiddenBuiltInMcpServers`): `node_repl` always, and
  `apple_data` unless `research.allowPersonalData` is on. Extension tools (`specs/extensions.md`)
  are not registered for the task (`extensionTools: false`), whatever their rating.

Resolution happens in the runtime that creates the session (`resolveDotProfileSnapshot` in
`apps/orvlet-cli/packages/core/src/agent-profile/dot-profile.ts`). It fails, and no session is
kept, when:

- the file is missing: "Your bot is not set up. Set it up in Settings → Bot.";
- the file cannot be read or is invalid: "Your bot's settings could not be read.";
- the bot is off: "Your bot is turned off.";
- for `dot-research` only, the bot is paused: "Your bot is paused." or research is off:
  "Proactive research is turned off."

### Read-only enforcement

`dot-research` uses the existing read-only profile gate of the permission service
(`apps/orvlet-cli/packages/core/src/permission/service.ts`, rule `profile.readOnly`): a call is
denied before modes, rules and Full access unless the tool is read-only and not destructive (or a
non-destructive session control). Memory and team writes are denied. Read-only Bash commands are
allowed through the normal checks; any other command is denied. Tools that are hidden are refused
without running ("Only offered tools run", `specs/tool-approvals.md`). Subagents inherit the ceiling
(`constrainChildToolListsToParent`). Calls that are allowed still go through approvals, the
approval reviewer and the secret-file prompt; an unanswered approval waits in the task like any
other.

- **Secret files are never read.** Under any read-only profile, a call that would read a file that
  may contain secrets (the same classifier as the secret-file prompt, `resolveSecretReadTargets`:
  `Read`, `Grep`, Bash and terminal commands, patches, links to such files) is denied with rule
  `profile.readOnly.secret` ("The <name> profile never reads files that may contain secrets."),
  even when a project rule would allow the read. The prompt is not offered.
- **No background writes.** A session with a read-only profile schedules no project memory
  extraction and runs no daily memory consolidation (`scheduleProjectMemoryExtraction`,
  `runDueMemoryConsolidation`). The other post-turn writers stay, because they only write the
  task's own records: the session title (from the first prompt), the optional turn brief (off by
  default, kept in the task), the task-search text of the task itself, and skill suggestions (a
  card; nothing is written unless the user presses Save).

### Bounded runs

A research turn is bounded by the runtime, not by its prompt. The `dot-research` snapshot carries
`maxToolSteps: 30` (`DOT_RESEARCH_MAX_TOOL_STEPS`; the snapshot field is `maxToolSteps`, 1–200,
`specs/agent-profiles.md`). In the turn loop (`applyProfileToolStepLimit`,
`apps/orvlet-cli/packages/core/src/runtime/methods/turn-loop.ts`), once the turn has made 30 model
steps the next step is offered no tools and gets the reminder "This run has used its 30 tool steps. No
tools are available now. Write your final report from what you already found." Tool calls that step
names anyway are dropped before the executor; its text ends the turn, and an empty answer ends it
with "This run reached its tool-step limit before writing a report. Nothing more was done." This
reuses the text-only boundary of the automation create limit.

The 30 steps are one budget for the whole run, not per runtime. A root turn of a session whose
profile sets `maxToolSteps` starts a budget (`beginTurnToolStepBudget`,
`apps/orvlet-cli/packages/core/src/runtime/tool-step-budget.ts`); the subagents and workflow actors
that turn starts receive the same object (`AgentRuntimeConfig.toolStepBudget`, runtime-only, never
persisted) and every model step of the parent and of each child takes one step from it. When a child
spends the last step, its own next step and the parent's next step are tool-free reports. Children
copy the parent's profile, so they also carry the read-only gate. A later message the user sends to
the task is a new root turn with a new budget.

The bound lives in the session's stored profile snapshot, so a research task resumed after a restart
keeps it, whatever the bot's settings are now. A build from before this field rejects the stored
snapshot (the schema is strict) and refuses the session instead of running it unbounded.

Not bounded by this: a read-only call that waits for the user's approval (it waits like any approval,
above), and the length of the final report itself (one model answer, bounded by the model's output
limit). Activity shows at most a 120-character preview of it.

### Only while you are away

Scheduled research runs only when the user is not working (OpenAI: "when the user is not working
with it"). The signals are local: Main attaches, to each scheduled dispatch, the seconds since the
last keyboard or mouse input on this Mac (`powerMonitor.getSystemIdleTime`, no permission needed)
and the number of tasks with a running turn in all windows. Nothing is sent anywhere. The running
count is Main's per-Host count plus each Host's **local turn count**: the local services count a task
from its sessions-index turn start until its terminal phase (`trackRunningTurns`,
`packages/services/src/dots/runningTurns.ts`, fed by the task index syncer's `onSessionTurnStarted`
and `onSessionTerminalEvent`) and the Host sends it as `localTurnCount` on
`agent-running-task-count-changed`; Main keeps it per Host (`hostLocalTurnCounts`) and forgets a Host
that exits. The quit guard keeps reading only `runningTaskCount`. (The first Electron run of this
phase, 2026-10-11, found that `runningTaskCount` alone never counts a local turn: it covers remote
tasks and the prompt RPC's lifetime only, so a scheduled run was dispatched while a project task was
running.) Limit: a turn whose terminal phase is never observed (its agent process ended) is counted
until that Host exits. At dispatch of a `dot-research` run with trigger `schedule`, after the stale-run check, the
Host (`checkDotResearchRunnable`) waits when a task is running ("Research waits while a task is
running.") or when there was input in the last `research.idleMinutes` minutes (0–120, absent means
5; 0 waits for running tasks only). A waiting run is answered with `failureKind: "deferred"` and
`retryAt` (five minutes later); the scheduler removes the claimed run row, releases the claim and
moves `next_run_at` to `retryAt` (`AutomationRepo.deferClaimedRun`). Nothing is recorded as run,
missed or failed, the dispatch attempts are unchanged, and the retry is a normal occurrence, so the
catch-up policy never treats it as missed. **Run now** carries no activity and never waits. The
always-on server schedule (`orvlet serve`) has no local user and does not wait.

## Proactive research

- Turning research on (Settings → Bot) creates one automation in the bot's own research
  workspace `~/.orvlet/dot/research` (under the data root; its own workspace identity, so it is not
  the "No project" workspace and has its own project memory), title "<name>: proactive research",
  a fixed prompt (`buildDotResearchPrompt`) that asks for findings, suggested next steps and
  questions for the user, mode `build` (Ask before changes), recurring every `intervalHours` hours,
  catch-up policy `skip`, and **agent profile `dot-research`**.
- `OrvletAutomation.agentProfile` (column `automations.agent_profile`, tasks migration
  `0014_automation_agent_profile`) is new. It is set only when an automation is created by a Host
  service; the agent's `automation/*` protocol requests and the Automations editor cannot set or
  change it, and an update keeps it. An automation with a profile cannot be bound to an existing
  task (`targetTaskId`): creation refuses, and a dispatch of such a row fails. The one exception is
  a research follow-up (below): `dot-research`, one-shot, bound to a research run's own task.
- Only Host code can set it: the agent service's RPC `createAutomation` (reachable from the
  renderer) drops `agentProfile`; the bot service creates the research automation through the
  Host-internal port (`getOrvletAgentInternalPort(...).createProfiledAutomation`), which the
  renderer cannot reach.
- **Downgrade (known limit).** Like `0009_automation_catch_up`, the column is ignored by a build
  from before this migration. If the user goes back to such a build while research is on, that
  build runs the research automation without the profile: in Ask before changes, so every write
  still waits for approval, but without the read-only gate, the hidden tools and the secret-file
  deny. Turn research off before going back to an older build.
- Turning research on creates the prompt `buildDotResearchPrompt`, which asks for **today's edition**:
  at most five cards, each starting with a `## ` title line (see "Daily editions").
- At dispatch the Local Host reads the stored automation again and passes its `agentProfile` to
  `createTask` (`openCronRunTask`, `packages/desktop/src/host/cronRunTask.ts`). The request from the
  scheduler is not trusted for the profile. When the stored automation cannot be read the run
  fails instead of running without its profile. The runtime then applies the profile as above;
  the Host refuses a profile the agent does not advertise (`proto.agentProfilesUnsupported`).
- **Idempotent and verified.** The service uses `research.automationId` only when that automation
  exists in the research workspace and carries the `dot-research` profile; otherwise it adopts an
  automation in the research workspace that carries the profile (the oldest; any other such
  automation is disabled) and only creates one when there is none. A failed settings write can
  therefore never lead to a second research automation.
- **Stale runs stop.** At dispatch of a `dot-research` run the Host reads `dot.json` first
  (`checkDotResearchRunnable`). When the file is missing or unreadable, or the bot is off, paused or
  research is off, the Host turns the automation off and fails the run with the reason and "The
  research automation was turned off." instead of letting the scheduler retry.
- Changing the interval or web access updates the automation; turning research off disables it
  (the automation and its history stay). Turning the bot off or pausing it disables the automation;
  resuming enables it again only when research is on.
- On the desktop, research runs only while Orvlet is running with at least one window open (the
  scheduler dispatches a run to a window's Local Host; with no window the dispatch is retried) and
  the Mac is awake, like every automation. For the rest of the time, see "Always on".

## Daily editions

Each research run that finished (`outcome: succeeded`) is one **edition**. The default interval is
24 hours, so research delivers one edition a day; the run is bounded by the run-wide 30 tool steps
and read-only like every research run.

- **Reading.** The Host reads the run's own task (`readSessionMessages` of the research workspace's
  agent) and splits it into turns (`dotTaskTurns`: each visible user prompt with the last visible
  assistant text after it). The edition is the first turn's answer, so a later follow-up or a message
  the user writes in the task never changes it. `parseDotEditionCards`
  (`packages/shared/src/dotEditions.ts`) makes cards from `##`/`###` headings: at most 5 cards, titles
  at most 120 and bodies at most 800 characters; text before the first heading is dropped; a report
  without headings is one card "Report". `IDotService.listEditions` returns the newest three
  editions; a task that cannot be read leaves out only its edition. After a relaunch a research task
  is not loaded in the research workspace's agent ("Session is not active"); the Host then resumes it
  (`readResearchTaskTurns`, the same resume as Activity Open: no turn starts and the task keeps its
  stored read-only snapshot) and reads it again. Follow-up results are read the same way.
- **Activity → Editions** shows the cards with **More like this**, **Less like this** and **Save to
  chat**, and **Open** for the edition's task.
- **Curate and remove feedback.** More or Less like this keeps a preference
  (`dotCardFeedbackText`: "More like this research card: <title>" or "Less like this research card:
  <title>", at most 500 characters) through `addFeedback`, so it is listed under Feedback and used by
  the next editions' instructions like any preference. The card then shows "You asked for more (less)
  like this." and **Remove feedback**, which removes that preference (`removePreference`). Running
  tasks keep the snapshot they started with; the next research run is resolved from the file again.
- **Revoke a connector.** The Sources line names what research may use: this folder, the web (when
  `research.allowWeb`), your tasks and connected apps (when `research.allowPersonalData`). **Revoke
  web** and **Revoke tasks and connected apps** turn the setting off through `setResearch`; the next
  research run's profile then does not offer `WebSearch`/`WebFetch`, or `SearchSessions`,
  `ReadSessionContext`, `app_list_tasks`, `app_get_settings`, `app_storage_usage` and `apple_data`.
- **Save a card to a chat.** Save to chat starts a new chat in the window's active project with the
  card as the draft ("From <name>'s research: <title>", blank line, body) through the ordinary New
  task path (`CreateTaskRequest.initialPrompt`). Nothing is sent until the user presses Send, and the
  chat runs under the user's normal mode and profile, not the research profile.
- **Scheduler cancellation.** **Stop editions** turns research off (`setResearch({ enabled: false })`):
  the automation is disabled, so the scheduler claims no further run, and a run that was already
  claimed is refused and turned off at dispatch ("Stale runs stop"). Waiting follow-ups are cancelled
  too (below).

## Follow-ups in a research chat

The user can ask the bot to look again later **in the same research chat**.

- **Explicit authorization.** In Activity, a finished research run offers **Follow up**. It opens a
  confirmation that says when the bot will continue that chat, that it runs once with read-only
  tools, and where the update appears; the user chooses a time (in 10 minutes, in 1 hour, tomorrow)
  and may add a note (at most 500 characters), and nothing is scheduled until **Schedule follow-up**.
  The agent cannot schedule one: only `IDotService.scheduleFollowUp` (Local Host) creates it.
- **What is stored.** A one-shot automation (`relativeDelayMinutes`, `recurring: false`, catch-up
  `run-once`) in the research workspace with title "<name>: research follow-up", mode `build`, agent
  profile `dot-research` and `targetTaskId` = the research run's task. Its fixed prompt
  (`buildDotFollowUpPrompt`) starts with "Follow-up research for <name>.", asks for a short update with
  read-only tools only, and quotes the note as data. The service refuses a task that is not one of the
  research automation's runs, refuses a second waiting follow-up for the same task, and refuses while
  research is not active. `AutomationRepo` accepts a profile on a bound automation only for
  `dot-research` and only one-shot. A follow-up is never adopted or disabled as the research schedule
  (`pickResearchAutomation` and the view skip bound automations).
- **Dispatch.** The Host reads the stored automation again (`readCronRunStoredBinding`) and
  `checkDotResearchFollowUpTarget` requires the request's task to equal the stored `targetTaskId` and
  to be a session of the bot's research automation (a run of `research.automationId` in
  `tasks-index.sqlite` whose `session_id` is that task). Only then may `openCronRunTask` resume the
  existing task (`researchFollowUpVerified`); it passes no profile, so the task keeps its stored
  read-only research snapshot and the run-wide tool-step bound. Any other bound profile still fails.
  `checkDotResearchRunnable` applies as for research (missing, off, paused or research off turns the
  follow-up off and fails it). A follow-up runs at the time the user chose: it does not wait for the
  user to be away.
- **Task identity.** The update is a new turn in the same task (same task id, same research
  workspace identity); no task is created.
- **Review surface.** Activity → **Follow-ups** lists every follow-up, newest first
  (`listFollowUps`): Scheduled (with its time), Running, Done, Failed (with the error) or Cancelled,
  with **Open** for the research chat. A Done follow-up shows at most 600 characters of its own answer:
  the n-th follow-up that ran in a task is matched to the task's n-th turn that starts with "Follow-up
  research for".
- **Cancel.** **Cancel** on a Scheduled follow-up disables its automation; it stays listed as
  Cancelled. Research off, Pause and the bot off cancel waiting follow-ups the same way. Everything is
  in `tasks-index.sqlite` and the task store, so a restart keeps the follow-ups, their states and the
  task they belong to.

## Always on

The bot keeps working without being asked in two places, both the user's own:

- **While Orvlet runs:** the research automation above, owned by the desktop's scheduler.
- **On an always-on machine:** `orvlet serve` on a Mac or Linux server the user keeps on runs the
  bot from that machine's own `~/.orvlet/cli/dot.json`. With `"dot": { "research": true }` in that
  server's `serve.json` it runs the bot's research on the bot's own schedule (`research.intervalHours`,
  read at every check, stopped by Pause, research off or the bot off), with the same `dot-research`
  profile, prompt and read-only enforcement as the desktop, in that machine's research workspace.
  `POST /v1/agents/dot/run` starts a conversation with the bot there, and `GET /v1/dot` reports its
  status and schedule. Behavior, ownership and state: `specs/headless-server.md`, "The bot on an
  always-on host".

The two schedules do not coordinate. A server that shares its bot file with a desktop app that also
runs research would run it twice, so the server schedule is off unless that server's `serve.json`
turns it on.

Verification of the always-on host: `tests/serve-dot-schedule.test.ts` (the schedule with a fixed
clock, every hold, no overlap, restart, linked-user permission) and `tests/headless-server-dot.test.ts`
(a real `orvlet serve` and `orvlet acp` with a scripted model on 127.0.0.1: the scheduled research run
is read-only and writes nothing, the bot answers through the API, and a paused bot holds research
after a restart). Owner check: keeping a real machine on (a Mac mini or server with its own provider)
and starting `orvlet serve` from launchd or systemd is the user's setup; Orvlet does not install a
service.

## Activity (Settings → Bot → Activity)

- Lists the research automation's runs, newest first (time, trigger, outcome or dispatch status,
  error), from `AutomationService.listRuns`. **Open** opens the run's task. The research folder
  usually has no workspace tab in the window, so this Open request carries
  `openWorkspaceIfMissing`: the Settings route opens a local tab for the research folder (never a
  remote one), activates it and repeats the request so the shell selects the task there. The task's
  transcript is then readable and a pending approval in it can be answered like in any task. Before
  this (found by the 2026-10-06 real-model run) Open closed Settings to the previous project. The
  first time the research folder opens as a project, the ordinary project trust question is asked;
  it is not answered for the user (trusting would let the folder's hooks, environment scripts,
  language servers and project MCP servers run). "Don't trust" is enough to read the run and answer
  its approvals.
- Also lists recent tasks started with the `dot` main-agent profile in every local project open in
  the current window. It reads the window's existing session-index projections, groups each report
  under its project identity, and shows the task title, status, bounded last assistant preview,
  changed-file count when available, and **Open** through normal task navigation. Open is pressed
  inside Settings, so it leaves Settings to the task's own project (activating that project's tab,
  not the previously active one) and selects the task, also when that project was not active
  (`useOpenTaskFromSettingsRoute`; the workspace shell handles the open request whether or not
  Settings covered it). The tab is found by workspace identity
  (`workspaceIdentity?.trim() || workspacePath`, `findWorkspaceTabForOpenRequest`) and remote
  session: a local request never selects a remote tab whose path happens to match, and a remote
  request only selects the tab of its own connection. When no tab matches, Settings closes to the
  previously active workspace. Before this, Open from Settings did nothing visible. Verification:
  `packages/ui/test/openTaskFromSettingsRoute.test.ts` (real tab store). Settled tasks
  remain visible for 30 days; archived tasks remain hidden. The bot identity is taken from the
  session's saved profile snapshot and carried as a bounded `agentProfile { id, name }` in
  `SessionSummary`. It includes no paths, prompts or tool output. The local Bot Activity excludes
  remote endpoints: another machine's `dot` profile id represents that machine's separately
  configured agent. After a restart the task list starts from the stored session summaries, which
  have no conversation snapshot yet; the agent adds each stored session's profile identity from
  the profile snapshot it already keeps for that task (`withStoredAgentProfiles`,
  `session-agent-profile.ts`), so Bot tasks stay in Activity across a relaunch. A session with no
  snapshot, or an unreadable one, gets no identity (it is not shown as a Bot task and the list still
  loads). Stored summaries also carry no reply preview, so for at most the 20 most recent stored
  sessions that have a profile identity the agent reads the session's stored messages and adds the
  last non-empty assistant text, cut to the same 120 characters as a live preview
  (`withStoredReplyPreviews`, `stored-session-preview.ts`). A session whose messages cannot be read
  keeps no preview; the list still loads.
- **Terminal status after a relaunch.** Stored summaries used to report every session as
  `completedSuccess`, so a stopped or failed task showed "Finished" after a relaunch. The agent now
  persists each session's phase when it changes, in `<cli storage>/session-phases/<sessionId>.json`
  (`{ version: 1, phase }`, written atomically by the agent that owns the session, next to the
  profile snapshots; `stored-session-phase.ts`). Only `running`, `completedSuccess`,
  `completedInterrupted` and `error` are written; drafts and temporary chats are not. At cold start
  the stored summary uses that phase: `completedInterrupted` shows as Stopped, `error` as Failed,
  `completedSuccess` as Finished, and a stored `running` means the owning agent ended during the turn,
  so it is shown as `completedInterrupted` (Stopped). A missing or unreadable file keeps the previous
  default `completedSuccess`. Like the profile snapshots, the phase file of a deleted session is not
  removed yet; it holds only the phase. Verification:
  `apps/orvlet-cli/packages/bootstrap/test/stored-session-phase.test.ts` and the relaunch check of
  `tests/fixtures/dot-activity-acceptance.mjs`. Verification: `apps/orvlet-cli/packages/bootstrap/test/session-agent-profile-index.test.ts`.
- Each live Bot task offers **Manage live work**. Expanding one task shows current root-turn and
  background-work activity from that task's own V4 conversation projection. The renderer leases
  only the selected task's read-only projection, and releases it when the row closes; it does not
  create a second task/work state store. A failed projection shows an explicit **Retry** action;
  failed or reconnecting projections hide controls while their data may be stale. A task turn can
  be stopped only when its live projection permits the existing Stop command. A running,
  cancellable background command or workflow can be
  stopped with `cancelBackgroundWork` routed to that task's owning session. Running subagents can be
  redirected with the existing `messageSubagent` command and validated message length; cancellable
  subagents can be stopped by their parent task. CommandInbox, runtime admission, owner checks and
  acknowledgements remain the authority for these actions. **Open** selects the exact task through
  normal task navigation.
- **Owner fencing of live controls.** A control acts on the run whose projection it was rendered
  from. Stop task, Stop (background work) and Redirect carry that projection's `logEpoch` as
  `baseLogEpoch`. The agent process that owns a session creates a new log epoch for it, so after
  the owning agent process exits and a new one takes the session, an older control's epoch no longer
  matches. CommandInbox answers any command whose `baseLogEpoch` is present and differs from the
  session's current epoch (or names a session this process has not loaded) with `stale`
  (`proto.staleLogEpoch`). The command is not forwarded to the new owner, because the turn or work it
  names belonged to the old run; the new run may show it as Interrupted (`specs/interrupted-turns.md`).
  The row then says "This control was for an earlier run of the task. Live activity was refreshed."
  and reconnects the projection (`recoverFromStaleAuthority`). Commands without `baseLogEpoch` are
  unchanged.
- **Dead owner.** When the owning agent process ends, the Host reports the runtime `unavailable`;
  the leased projection leaves the live state (connecting, then live again from the new owner or an
  error with Retry) and the row hides its controls until it is live again. Verification:
  `packages/ui/test/dotLiveWorkStaleOwner.test.tsx` (controls hidden while the projection is not
  live; every control sends its snapshot's epoch; a stale ack is reported, not treated as success) and
  `apps/orvlet-cli/packages/bootstrap/test/command-inbox-epoch-fence.test.ts` (stale epoch rejected
  for a non-row command; matching epoch admitted; no epoch unchanged).
- **Editions** and **Follow-ups**: see "Daily editions" and "Follow-ups in a research chat".
- **Run now** starts a research run (the Automations Run now path).
- **Pause** / **Resume** set `paused` and disable or enable the research automation. This holds
  future research dispatch and rejects stale research runs. It does not pause an already running
  research turn or any other Bot-profile task. **Stop** on a research run stops that task's current
  turn through the task service. Redirecting the main Bot task is done by opening it and writing in
  it; the inline **Redirect** action applies to its live subagents.
- **Feedback**: a text field on the Activity section saves a preference (at most 500 characters).
  Preferences are listed with **Remove**. New bot tasks and research runs use the updated
  preferences; running tasks keep the snapshot they started with.

## Composer

The Profile menu offers **<bot name>** (id `dot`) when the Host reports an enabled bot. Choosing it
changes no mode or model. A remote workspace whose agent reads its own `~/.orvlet/cli/dot.json`
on the remote machine uses that machine's bot, if any.

## What maps to existing features

| Bots capability | In Orvlet |
| --- | --- |
| Its own computer and browser | Orvlet's own workspace for tasks without a project, per-task browser partitions in the browser pane, SSH and Docker workspaces; Computer Use is off until turned on in Settings and asks per app. While Computer Use acts for the selected task, its Agent computer panel shows the picture, the workspace (Open in Finder) and the task's own browser tab (Open) (`specs/agent-computer-browser-v153-row1371.md`). Proactive research is offered no browser or Computer Use tool. |
| Several projects | Tasks, subagents, agent teams, dynamic workflows and goal mode. |
| Channels | Messaging channels (Telegram, Slack, Discord), remote control from a phone, voice conversation. There is no Microsoft Teams channel. |
| Rules and auto-review | Permission modes and rules, the approval reviewer and its hard limits. |
| Learning | Project memory, plus the bot's preferences above. |
| Saved passwords | Not built. Website sign-ins with the macOS Passwords app would need the page to be filled without the value reaching the model, and the embedded browser has no password manager integration; this stays open. |

## Verification

- `tests/dots-shared.test.ts`: schema bounds, defaults, parse errors, prompt and
  instructions builders.
- `apps/orvlet-cli/packages/core/test/dot-profile.test.ts`: resolution and refusals; the research
  snapshot is read-only, hides the listed tools and all user MCP servers; the permission service
  denies write tools and writing Bash commands under it in every mode, including Full access, and
  allows read-only ones.
- `apps/orvlet-cli/packages/bootstrap/test/session-dot-profile.test.ts`: the runtime reads
  `dot.json` under `HOME`, snapshots the profile and refuses a missing, invalid, off or paused bot.
- `packages/services/test/automationAgentProfile.test.ts`: migration 0014, create and read back,
  update keeps the profile, a bound automation with a profile is refused.
- `tests/cron-run-agent-profile.test.ts`: `openCronRunTask` passes the profile to `createTask` and
  refuses a bound task with a profile.
- `packages/services/test/dotService.test.ts`: save, feedback, research on/off/interval, pause and
  resume against a real `AutomationService` over a temporary database; an unreadable file is never
  overwritten; an existing research automation is adopted instead of creating a second one, a
  foreign `automationId` is not rewritten, and `checkDotResearchRunnable` turns stale runs off.
- `apps/orvlet-cli/packages/core/test/dot-research-isolation.test.ts`: the secret-file deny
  under a read-only profile (`cat ~/.ssh/id_rsa`, `Read` of `.env`) even with an allow rule; no
  memory extraction or consolidation for a read-only session; hidden built-in servers and no
  extension tools.
- `apps/orvlet-cli/packages/core/test/profile-tool-step-limit.test.ts`: a looping turn under
  `maxToolSteps` runs exactly that many tool steps, then one tool-free step with the reminder; tool
  calls named on that step never start; an empty answer ends with the fallback; a turn that reports
  earlier is unchanged; no bound without the field; the next turn is bounded again (streamed and not).
- `tests/headless-server-dot-research-bounds.row1372.test.ts` (built CLI, real `orvlet serve` and
  `orvlet acp`, scripted model on 127.0.0.1, isolated HOME): the bot's own schedule starts research;
  the model tries a subagent that writes, `sh -c`, `bash -c` with a redirect, `find -exec`, a Python
  write, `tee`, `xargs`, `env`, a background command, a project skill whose `allowed-tools` grants
  `touch`, `Write`, `ScratchpadWrite`, `app_message_task`, `SendMessage`, the browser and a Computer Use
  tool, then keeps calling Read. Every write is denied by `profile.readOnly` or refused as not offered,
  the subagent is offered no write tool and its `touch` is denied, nothing is written, the turn ends
  after 30 tool steps with a tool-free report, and the stored snapshot carries the bound. After the
  server restarts, the next scheduled run is refused and bounded the same way.
- `tests/cron-run-agent-profile.test.ts`: research waits while a task runs or while there was input
  within `idleMinutes` (default 5, user value, 0), runs once the user is away; Run now and other
  automations never wait. `tests/desktop-scheduler-runtime.test.ts`: the real scheduler code moves a
  deferred occurrence to `retryAt` without recording it. `packages/services/test/automationCatchUp.test.ts`:
  `deferClaimedRun` removes the claimed row, keeps the attempts, and the retry is claimed and dispatched,
  not missed. `packages/services/test/dotRunningTurns.test.ts`: the local turn count.
- `tests/dot-editions-shared.row1372.test.ts`: at most five bounded cards, card feedback text,
  follow-up prompt and request bounds, edition and follow-up turns.
  `packages/services/test/dotEditions.test.ts` (real `AutomationService`, temporary database): the
  research prompt asks for an edition; a finished run is an edition; curated feedback is a preference
  and Remove feedback takes it back; an unreadable task leaves out only its edition; a follow-up is a
  one-shot `dot-research` automation bound to the run's task, refused for another task, never adopted
  as the research schedule, cancellable, shows its own answer, and is cancelled when research stops.
  `tests/cron-run-agent-profile.test.ts`: a verified follow-up resumes its task without a profile; the
  target must match the stored binding and be a research task. `packages/services/test/automationAgentProfile.test.ts`:
  only a one-shot `dot-research` automation may be bound to a task.
- `packages/ui/test/dotSection.test.ts`: the Settings → Bot status line, goals parsing, intervals,
  run labels and the composer's bot item (only while the bot is set up, readable and on).
- Isolated Electron check (2026-09-30, scripted fake model on 127.0.0.1, isolated HOME): Settings →
  Bot set up "Juniper" with two goals, research on created the automation, Run now started a
  research task whose model requests carried the "Juniper research" profile and offered no Edit,
  Write, web, message, terminal, routine, app-changing or Computer Use tool; the model's
  `touch dot-research-probe.txt` Bash call was denied with "The Juniper research profile only
  allows read-only tools." and no file was written; Activity showed the run as Finished with Open;
  Pause held research; the Profile menu offered Juniper and a task started with it ran with the
  bot's instructions and the normal tool set.
- `tests/fixtures/dot-background-research-real-app.row1372.mjs` (opt-in Electron, Full prompt
  profile, disposable home, scripted model on 127.0.0.1; run 2026-10-06): with the user in a project
  task, the cron scheduler dispatched the research automation (`trigger: schedule`; the fixture only
  moved the stored `next_run_at` of the disposable database 20 s ahead, because the shortest interval
  is one hour). An ordinary task on the same profile was offered 107 tools (including
  `app_message_task` and the browser's `mcp__node_repl__js`); the research run was offered 33, none
  that write, send messages, change the app or control a browser or computer. A Read in the research
  workspace ran; `touch` was denied by `profile.readOnly`; Write, `app_message_task`,
  `app_change_setting`, `app_start_worker` and `mcp__node_repl__js` were refused as not offered; no
  file was written; Activity showed the run as Scheduled. The first run of this fixture found the
  stale hand-written app-control list (above). Note: a read-only Bash call that needs approval (`ls
  -la` in the research workspace) waits for an answer like any approval, so an unattended run can
  stay running until the user opens it.
- Owner check: none of this touches the microphone, camera, Screen Recording, Accessibility or
  Touch ID. A real model run of a research task is an owner check: turn the bot and research on,
  press Run now in Settings → Bot, and confirm that the task's write attempts are denied.

### Runtime export boundary

Bot settings file loaders (`loadDotSettingsFile`, `resolveDotSettingsFilePath`)
are Host-only exports from `@orvlet/services/node`. The desktop Host uses that
entry; renderer consumers keep using `IDotService` from the browser-safe services
contract. Importing the browser entry never evaluates bot file paths or filesystem
code. This changes module ownership only, not bot settings or file locations.
