# Background tasks pane

A side-pane tab, **Background tasks**, that lists everything running in the background for the
open task and lets the user watch, stop and open it. It reads existing state sources; it does not
own task state, start work or add a stop path.

## Scope and identity

- One tab per task: id `background-tasks:<workspaceKey>:<rootSessionId>`, visible only while that
  task (its root session) is open, like the background output tab. Workspace identity is
  `workspaceIdentity?.trim() || workspacePath`; the remote session id travels with the tab.
- It opens in the side pane region it was last moved to (`specs/side-pane-layout.md`).

## Sources (read only)

| Section | Source | Owner |
| --- | --- | --- |
| Commands | `snapshot.backgroundWorks` of kind `bash` of the task's root session, through a session lease (`V4PaneConversationProvider` + `layer.acquire`), plus the output endpoint `backgroundBashOutputV4` for the live tail and final status | agent runtime (CLI projection) |
| Agents | `snapshot.subagents.running` joined with `backgroundWorks` of kind `subagent` (same join as the status panel, `buildConversationStatusPanelModel`) | agent runtime |
| Workflows | `snapshot.workflowRuns` joined with `backgroundWorks` of kind `workflow` (same join) | agent runtime |
| Dev servers and actions | `IEnvironmentService.listRuns` and `onDidChangeRun` for the project (`useProjectEnvironment`), local projects only | window's Local Host |
| Pull request | the task's watch in the pull request watch store (`useTaskPullRequestWatch`) | window's Local Host |

Interactive terminal sessions (`TerminalStart`, `specs/interactive-terminals.md`) are background
works of kind `bash` and appear under Commands with their command, output tail and Stop.

A monitor (`Monitor`, `specs/monitor-tool.md`) belongs to the command it watches: it has no row of
its own, and stopping the command ends the monitor. Scheduled wake-ups have no runtime in this
build, so there is no section for them. Automations are listed in the Automations view, not here.

Finished commands: `backgroundWorks` drops a command once its result is delivered to the task. The
pane keeps, in its own component memory only, the last 20 commands it saw running in this task so
their final status stays visible; the status itself is read from the output endpoint (completed,
failed, timed out, cancelled, could not start). **Clear finished** hides the finished rows in this view and
calls `clearFinishedRuns` for the project's environment runs. Nothing is persisted.

## Kinds, tokens and workflow breakdown (row 1581)

Kinds shown: **Shell** (background `bash` work, including interactive terminals), **Monitor**,
**Agent**, **Workflow**, plus Dev server / Action and Pull request.

- Monitor: the `Monitor` tool emits `background_task_started` / `background_task_completed` with
  `taskKind: "monitor"`, `cancellable: false`, title `Monitor <command description>`; the
  projection's `BackgroundWorkSummary.kind` gains `monitor`. The watcher owns no process, so the row
  has no Stop; it finishes when the monitor stops (match, limit, timeout, command end or the
  command being stopped). It is listed Finished, not as a result to deliver.
- Tokens: a finished agent's summary carries `totalTokens` (the runtime task's usage). A running
  agent shows its own session's cumulative tokens, read through a lease (`AgentUsageProbe`): each
  model request the agent completes (`ModelComplete` with query source `subagent`, emitted in the
  child session) adds its usage to that session's `usage.cumulative`, so the figure grows while the
  agent runs. The child's context meter and the parent's usage are not changed by it. Before the
  agent's first request completes the row shows no figure (unknown, never zero). A workflow row
  shows `usage.spentTokens`.
- Agent model: read from the agent's own session (`config.model`) through a lease, shown in the
  expanded row.
- Workflow expansion: phases in order (done, in progress, not started, with rounds) from
  `phaseNames`/`phases`/`currentPhase`, and one line per agent from `nodes` (world reads are not
  agents): status, model (`subagentModel`, else the task's model), tokens, elapsed, tool calls and
  the last tool while running. Protocol additions (all optional, absent = unknown):
  `WorkflowRunNode.startedAt/endedAt` (projection event time, `at` on the reducer envelope) and
  `WorkflowRunNode.tokens` (the engine's `usage-updated` now names the ask, `instance` and
  `tokens`, in addition to the unchanged run total).

## Rows

Each row shows an icon for its kind, the title, a status word (Running, Completed, Failed, Timed
out, Stopped, Waiting for result, Could not start), elapsed time (updated once a second while
running; start to end once finished) and, for commands, the last lines of output (at most 8 KiB,
polled once a second while the row is expanded and running, the existing endpoint's cadence).
Rows are grouped Running then Finished. A row is a disclosure (`aria-expanded`) that shows the
output tail and the actions.

Actions (only shown when they apply, so there is no dead control):

| Action | Commands | Agents | Workflows | Dev servers / actions | PR watch |
| --- | --- | --- | --- | --- | --- |
| Open output | opens the background output tab (full log file link inside) | opens the agent's session tab | opens the workflow run tab (needs its tool call) | opens the run output viewer | — |
| Stop | `cancelBackgroundWork { workId }` (when `cancellable` is not false) | `cancelBackgroundWork { workId: controlWorkId }` | `cancelBackgroundWork { workId: runId }` | `cancelRun { runId }` | — |
| Copy command | the command when the projection carries it | — | — | the run's command | — |
| Open in browser | — | — | — | the server's URL (browser pane) | the PR URL (default browser) |
| Open in terminal | opens a side-pane terminal in the task's workspace | — | — | opens a side-pane terminal in the run's directory | — |

- Stop goes through the same command the conversation's cards use (`sendCommand` of the lease's
  conversation, runtime CommandInbox admission, owner and lease routing unchanged). A rejected or
  failed stop is shown inline on the row ("Could not stop: <reason>") and logged; the row keeps its
  running state until the runtime reports otherwise. While a stop is in flight the button reads
  "Stopping…" and is disabled.
- Copy writes plain text through the clipboard API and confirms with a toast; a failure shows an
  error toast.
- The command text: `BackgroundWorkSummary` gains an optional `command` (at most 4000 characters)
  filled by the CLI projection from the background task payload. Older runtimes omit it; then Copy
  command is not offered.

## Entry points

- Composer: the running-work button (named "N background tasks", tooltip "Open Background tasks")
  opens this tab for the task where the pane's host has a side pane (a single running workflow run
  still opens its run details, as before; elsewhere it still opens the status panel).
- Tool cards: a Bash card that started a background command (`run_in_background`, or a result
  that reads "Command running in background with ID: <id>.") has **Open in Background tasks**,
  which opens the tab and expands that command's row when the id is known.
- Side pane add menu and empty-pane launcher: **Background tasks** (when a task is open).
- Requests travel through a window-level request bridge (`backgroundTasksBridge.ts`, same pattern
  as the environment browser bridge): the caller names workspace, remote session and root session;
  only the matching workspace's panel owner consumes it.

## Layout suggestion

When a background command, agent or workflow of the open task starts while a Browser tab is shown
in the side pane's upper region, there is no lower region and Background tasks is not open, a toast
offers **Show below Browser** (with **Not now**). Accepting opens Background tasks in the lower
region and records that preference (rule 2 of `specs/side-pane-layout.md`). The suggestion is
offered once: showing it records `suggestionOffered` in the stored layout, so it does not return
after it was dismissed or ignored. It is never applied without the click. The start is detected by
the task's conversation pane (the running count rises; the first count after opening a task is not
a start) and delivered to the window's panel owner through the same bridge module.

## Empty and error states

- No work: "Background tasks appear here" with one line explaining what appears.
- A source that fails (environment list, output endpoint) shows its error on that section or row
  with Retry; other sections keep working.

## Model-facing agent controls

The agent controls its own subagents with tools, not with this pane:

- `Agent` with `run_in_background` starts one; `SendMessage` steers a running agent or resumes a
  stopped or finished one from its stored transcript; `TaskStop` stops it; `TaskOutput` reads its
  result.
- `ListAgents` (read-only, no approval, offered wherever `Agent` is offered) lists the subagents
  this task's runtime is tracking, oldest first: agent id, type, description, status (running,
  completed, failed, cancelled, stopped, killed or lost), whether it runs in the background, start
  time and, once finished, the end time. The optional `status` input `"running"` narrows the list to running agents. The
  list comes from the runtime's own task registry (the same one TaskOutput and TaskStop read); it
  shows no other task's agents and no commands or workflows. An agent the runtime no longer tracks
  (for example after the task was reopened) is not listed, but its id still works with SendMessage.

The user steers, revives and stops subagents from the Subagents directory pane
(`specs/agent-teams.md`, "Subagent roster actions"): the `messageSubagent` command takes the same
path as SendMessage, and Stop is the `cancelBackgroundWork` above.

## Long MCP tool calls move to the background (ledger row 1794)

An MCP tool call that is still running after a threshold moves, by itself, to the same place a
user's Send now (Join) moves it (`specs/queued-prompts.md`, ledger row 1661): the call keeps running
on its MCP connection under the task's own registry (`McpBackgroundCalls`), the tool returns at
once with "The MCP call <server>/<tool> ran longer than N seconds, so it was moved to the
background; it keeps running as background task mcp_…", the Background tasks pane lists it as
"MCP <server>/<tool>" with Stop, and when the server answers the result (limited like any MCP
result) reaches the agent as the usual task notification, so the task stays usable meanwhile.

- **Threshold:** `mcp.autoBackgroundMs` in the user's configuration file (`~/.orvlet/cli/config.json`),
  default 120000 (two minutes). `0` turns the automatic move off. A value that is not a
  non-negative integer is reported as a configuration error and ignored. Project files never set it.
  The runtime option `runtimeConfig.mcp.autoBackgroundMs` overrides the file (SDK/Host callers).
- **Scope:** main tasks only (like Join). A call that settles first returns its own result; a user's
  Send now (Join) before the threshold still moves it at once. The call's own idle timeout
  (`timeoutMs`, reset by progress) and hard limit still apply to the background call.
- Nothing is persisted: a restart loses a running background call exactly as it loses a running
  background command.

Tests: `apps/orvlet-cli/packages/core/test/mcp-auto-background-row1794.test.ts` (threshold rules, the
registry adopts the call, settle/not-settle/0/Join) and
`apps/orvlet-cli/packages/bootstrap/test/v4-mcp-auto-background-row1794.test.ts` (real protocol agent,
real stdio MCP server whose tool takes 5 s, threshold 1 s from the config file: the turn continues,
the pane lists `mcp_…`, the result arrives as a notification; a short call stays in the foreground;
0 keeps the long call in the foreground).

## Verification

- `packages/ui/test/backgroundTasksModel.test.ts`: aggregation (running and finished grouping,
  subagent and workflow joins, environment runs filtered to the project, PR watch row, retained
  finished commands and their limit, stop targets, command availability, elapsed formatting).
- `apps/orvlet-cli/packages/cli/test/subagent-control-e2e.test.ts`: the model-facing controls on
  a real background agent in the built CLI (scripted model on 127.0.0.1, isolated home). Agent
  with `run_in_background` launches it; SendMessage while its turn runs is steered into that turn
  and appears in the agent's next model request; TaskStop stops it (`local_agent`); a later
  SendMessage to the stopped agent resumes it in the background from its stored transcript, and
  TaskOutput returns the resumed agent's answer.
- `packages/shared/test/workflow-runs-node-usage.row1581.test.ts`,
  `apps/orvlet-cli/packages/dynamic-workflow/test/usage-attribution.row1581.test.ts`,
  `apps/orvlet-cli/packages/core/test/monitor-tool.test.ts` (monitor events),
  `apps/orvlet-cli/packages/bootstrap/test/v4-background-tasks-pane.row1581.test.ts` (real agent over
  stdio: shell + monitor + agent summary/model, a real workflow run whose per-agent tokens sum to
  the run total with start and end times, and a background agent whose own session reports its
  tokens while it is still running without changing the parent's usage).
- `tests/fixtures/background-tasks-pane-real-app.row1581.mjs`: real Electron app, disposable profile,
  scripted loopback model; kinds, states, elapsed, tokens (including a running agent whose next
  model request is held), workflow expansion, output tail, Stop of a command and of a running agent.
  Needs the desktop build. Receipt:
  `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1581/`.
- Real app (isolated profile, local model): open the browser pane, have the agent start a
  background command, open Background tasks, move it to the bottom, watch the output tail, stop it.

## Stopped by the agent (row 2841)

A background task the agent stops itself with `TaskStop` records `stoppedBy: "agent"` (from the stop initiator
`model`; a stop by the user records `"user"`). The field travels on the background-task event, the protocol
`backgroundWorks` summary and the pane item, and the row of a stopped task shows "· by agent" next to its
Stopped state (`background-task-stopped-by-agent`). A stop by the user shows no label. The user's own shells
(terminal tabs) are never listed here or stopped by the agent.
