# Subagent delegation controls

Rows 1787 (delegation mode), 1788 (runaway caps), 1838 (nested subagents with a depth limit), 1779
(CSV fan-out) and the `effort` key of agent definitions (row 1834). They extend `specs/forked-subagents.md`,
`specs/agent-teams.md` and `specs/agent-profiles.md`; the rows they extend are 55, 56 and 717.

All of it is runtime state of one task. Nothing is sent anywhere and nothing is persisted except the
user's own config-file values.

## Settings

The user's `config.json` (and the host's `runtimeConfig.subagents`, which wins) takes a `subagents`
section:

| Key | Meaning | Default |
| --- | --- | --- |
| `maxDepth` | How many levels of subagents may nest. `1` allows the task's own subagents only (nesting off). Range 1 to 8. | `3` |
| `maxConcurrent` | Subagents of the task running at the same time. | `8` |
| `maxSpawns` | Subagents the task may start in total, until it is cleared. | `50` |
| `maxWebSearches` | Web searches the task and all its subagents may run, until it is cleared. | `100` |
| `delegation` | `off`, `on_request` or `proactive`. | `proactive` |

Invalid values (non-integers, below 1) fall back to the default; they never raise a limit silently.

## Delegation mode (row 1787)

`delegation` decides whether the agent may start subagents, per task and per turn.

- **off**: the tools that start subagents (`Agent`, its `Task` alias, `TeamDispatch`, `CsvFanout`)
  are not in the tool list of the model request, and a call to one is refused as not offered.
- **on_request**: the tools are offered and the `Agent` description adds "start a subagent only when
  the user explicitly asks".
- **proactive** (default): the tools are offered and the description invites delegating independent
  or parallel work without being asked.
- **Per task**: `subagents.delegation` at start, and `setSubagentDelegation(mode)` on the live
  runtime (applies at the next model request). The v4 command `setSubagentDelegation` sets it from
  the desktop and reports it in the task's controls.
- **Per turn**: the turn option `subagentDelegation` overrides the task's setting for that turn
  only; the next turn uses the task's setting again. A queued guide message joins the running turn
  and does not change the turn's mode.
- A subagent inherits the setting of its parent task.
- **Desktop picker (row 1787).** Once a task exists, the composer toolbar has a **Subagents** picker (Off, When asked,
  Proactive) beside the advisor picker. Choosing a mode sends `setSubagentDelegation`; the session config
  (`config.subagentDelegation`, additive, seeded from the runtime) reports the mode back, so the picker shows what
  the next model request will use (Proactive until reported). A failed command shows a notice. Not shown for a draft
  or an external agent. Real-app proof: `tests/fixtures/delegation-picker-real-app.row1787.mjs` (Off removes the
  Agent tool from the next request, Proactive restores it).

## Runaway caps (row 1788)

One `SubagentBudget` belongs to a task; its subagents at every depth share it, so a cap counts the
whole task.

- `maxConcurrent` and `maxSpawns` are checked when a subagent is started by any path (`Agent`,
  `TeamDispatch`, `CsvFanout`, background starts). A refused launch is not counted. A subagent holds
  its slot until its task is terminal (completed, failed or stopped), including after it moved to
  the background.
- `maxWebSearches` is checked by every `WebSearch` call of the task and its subagents.
- Hitting a cap is a visible notice: the tool call fails with a recoverable error whose message
  names the cap and its value ("Subagent limit reached: ... (limit N)", "Web search limit reached:
  ... (limit N)") and tells the model to stop delegating or searching; the error is the notice the
  user sees in the transcript, and a `subagent.cap.reached` log line records the cap and its limit.
- The counts reset when the task is **cleared**: a new task starts at zero, and the "clear"
  compaction strategy (which keeps only the current turn) calls `resetSubagentLimits()`. The running
  count of concurrent subagents is never reset by it; it follows the subagents that are really
  running.

## Nested subagents (row 1838)

A subagent at nesting depth `d` (the task is 0, its subagents 1, their subagents 2, ...) may start
subagents of its own while `d + 1 <= maxDepth`. With the default `3`, levels 1, 2 and 3 exist and a
level-3 subagent cannot delegate; with `1` no subagent can delegate (the previous behaviour).

- A subagent that may delegate gets the `Agent` tool in its tool list (an explicit `tools:` list of
  its profile still decides which tools it has). One that may not has no `Agent`, `Task` or
  `TeamDispatch`.
- Children share the task's budget, delegation mode and profiles.
- The `subagent_spawned` event carries `depth` and, when the profile sets one, `effort`; its model
  is already recorded. The event is appended to the session of the runtime that started the
  subagent, so a nested subagent's event is in its parent subagent's session, and each subagent's
  own session lists its children.
- The background tasks panel shows each subagent's model and effort, and nests the subagents of a
  subagent under their parent.

## Effort in agent definitions (row 1834)

An agent profile's front matter may set `effort: <level>` (one lowercase word such as `low`,
`medium`, `high`, `xhigh`, `max`). The subagent runs with that reasoning level when its model lists
it among its reasoning levels; otherwise the model keeps its default level and the runtime logs
`subagent.effort.not_applied` with the reason. The level never reaches a model that does not offer it.

## Pinned subagent effort (row 2476)

`subagents.effort` (config file or host runtime config; one lowercase word such as `low`, `medium`, `high`,
`xhigh`, `max`) pins the reasoning level every subagent runs at, nested ones included. It wins over an agent
profile's own `effort`, and like it applies only when the subagent's model lists that level (otherwise the model
keeps its level and `subagent.effort.not_applied` is logged with the reason). Unset (the default) leaves each
profile's `effort` and the model's own level alone. Like the other `subagents.*` controls it is a config
file / host runtime config value (`apps/orvlet-cli/packages/bootstrap/src/app/subagent-controls-config.ts`),
so the desktop agent honors the user's config file. The desktop setting **Agent behavior → Magic keywords →
Apply reasoning levels from keywords** (on by default) turns off the one-turn effort raise of a keyword such
as `ultrathink` without removing the keyword's model or instruction effects (`specs/magic-keywords.md`).

## CSV fan-out (row 1779)

`CsvFanout { input_csv, file_path, prompt_template, subagent_type?, max_concurrency?, max_rows?, overwrite? }`
runs one subagent per row of a CSV file.

- `input_csv` must be inside the workspace and have a header line; `file_path` is the output CSV (it
  must not exist unless `overwrite` is true, and must differ from the input). The call needs
  approval like `Write` to `file_path` (the same path rules apply).
- `prompt_template` uses `{{column}}` placeholders; a column the CSV lacks refuses the call before
  anything runs. Each row's prompt ends with a note that its values are data from a file, not
  instructions.
- Up to `max_concurrency` rows run at once (default 4, at most 16, never above the task's
  `maxConcurrent`). A file with more than `max_rows` (default 200, at most 1000) rows, or with more
  rows than the task may still start subagents, is refused up front.
- Progress is a tool progress report ("N of M rows done, about 1m 20s left"): the estimated time
  left is the mean time per finished row times the rows left. A row that moved to the background is
  waited for.
- The output CSV has every input column plus `result`, `status` (`succeeded`, `failed`,
  `cancelled`) and `error`. A result or error that starts with `=`, `+`, `-`, `@` or a control
  character is written with a leading apostrophe so a spreadsheet does not run it. Cancelling
  keeps finished rows and marks the others `cancelled`.

## Reachability

- Config file and host runtime config: `subagents.*` (above), mapped by
  `apps/orvlet-cli/packages/bootstrap/src/app/runtime-config.ts`.
- Per-task and per-turn mode: `AgentRuntime.setSubagentDelegation`, `executeTurn(..., { subagentDelegation })`.
- ACP/SDK: unchanged; the SDK passes `subagents` through its runtime config.

## Verification

- `apps/orvlet-cli/packages/core/test/subagent-delegation-controls.test.ts`: a real runtime with a
  scripted model: nesting at the default depth, `maxDepth` 1, the spawned event's depth, each
  delegation mode in the model request's tool list and Agent description, the per-turn override,
  the live setter, the spawn cap with its refusal text and reset, the concurrent cap, slot release,
  the web search cap and defaults.
- `apps/orvlet-cli/packages/core/test/csv-fanout.test.ts`: the CSV reader and writer, template
  filling, formula guarding, the ETA, one subagent per row with the output CSV and progress events,
  refusals, the spawn-cap pre-check, background rows and cancellation, and the web search cap in
  the real `WebSearch` handler.

## Resuming a failed or stopped subagent (row 2404)

A background subagent that failed or was stopped keeps its stored transcript. `SendMessage` to its id (or
the desktop roster's message action) resumes it in the background (`delivery: "resumed_background"`): the
new run starts from the stored transcript (`resumeFromStore`) with the message as its next prompt, so it
continues from the last completed step instead of starting over, and the same agent id, output file and
profile are kept.

The parent is told twice: the `SendMessage` result says the agent "was stopped (failed); resumed it in the
background with your message", and the session records a `subagent_spawned` event marked `resumed`. When the
resumed run ends, its completion notice reads `Agent <type> task "<description>" (resumed) completed.` (or
failed or stopped), so the parent can tell it from a first run. The registry task carries `resumed: true`
from the resume on.

Code: `core/src/subagent/runner.ts` (`resumeTerminalAgentInBackground`), `completion-notification.ts`.
Executed: `apps/orvlet-cli/packages/core/test/subagent-resume.row2404.test.ts` (2: a failed and a stopped
agent, run through the real subagent port with a scripted runner) and
`apps/orvlet-cli/packages/bootstrap/test/v4-subagent-message.test.ts` (real protocol agent: stop, then revive
keeps the earlier steer in the transcript). Not run: a real model failing mid-task.
