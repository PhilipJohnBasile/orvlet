# Subagent limits (row 2070)

Whether a chat may start subagents and how many may run at once, as a global default and an override
for one project. The Host owns the file; the agent reads it. Nothing is sent anywhere and no network
request is added.

## Storage and resolution

- `<storage root>/subagent-limits.json` (`SUBAGENT_LIMITS_FILE_NAME`), written atomically by
  `IAgentCustomizationService.saveSubagentLimits` and read by `getSubagentLimits` (the Local Host's
  customization service, like prompt templates). Shape: `{ "version": 1, "global": { "allowed"?: boolean,
  "maxConcurrent"?: 1..16 }, "projects": { "<project key>": { ... } } }`. The project key is
  `workspaceIdentity?.trim() || workspacePath`, so a remote workspace and a local one with the same path
  never share an override. At most 500 projects.
- Resolution (`resolveSubagentPolicy`): each field takes the project's value, else the global value, else
  the default (allowed, no cap). Absent fields are "not set here". An unreadable file means no limits apply
  and Settings refuses to overwrite it ("Fix or remove it before saving.").
- A count is a whole number from 1 to 16; any other value is refused with that message and nothing is
  stored. A null or empty value clears a scope, so a project follows the global default again.

## Settings → Agent behavior → General

- **Subagents (all projects)**: Allow subagents (Allowed or Off) and **Subagents at once per chat**
  (a number 1 to 16, empty for no limit) with Save.
- **Subagents (this project)** for the open project: the same two rows, the allowed choice also offering
  **Use the global default**, a **Global** or **Custom** tag (Custom while the project has its own value),
  and **Reset**, which clears the override.

## Effect

- `withSubagentLimits` (core `subagent/limits.ts`) wraps the Agent tool's subagent port when the runtime
  has `subagentLimits` (set by the bootstrap for a task's own agent, not for subagent or workflow children).
  A launch is refused with an error the model sees ("Subagents are turned off for this project in
  Settings.") when subagents are off. When the chat already runs its limit the launch waits for a free slot
  instead of failing (see "Waiting launches"). A foreground launch counts until it
  returns, a background one until its task ends.
- The policy is read again when a turn first launches a subagent, so a change in Settings reaches an open
  chat at its next idle point (its next turn) and never changes a turn that is already running. A read
  failure keeps the previous policy.
- A task that starts while subagents are off (at the project level or globally) does not offer the Agent tool
  at all (the customization read marks `subagentLimits.offAtStart`). A task already open keeps the tool in its
  list when subagents are turned off later; the launch gate refuses with the reason, which the model sees in the
  error. Only launches made by the Agent tool are limited; the workflow runtime's own
  concurrency is unchanged.

## Waiting launches (row 2406)

- The cap is the smaller of the Settings value (project, else global) and the environment variable
  `ORVLET_MAX_SUBAGENTS` (a whole number 1 to 16; anything else is ignored). The variable applies to every
  chat of the process, with no Settings value needed; it is read when the runtime builds its subagent port.
- A launch over the cap is queued in arrival order. Its Agent tool call stays running and carries the line
  `Waiting for a free subagent slot (R of M running, P waiting)` as `tool_call_progress`; the v4 projection
  puts it on the running Agent row (`mcpProgress`) and the Agent row shows it as its secondary text until
  the launch starts. A finished subagent hands its slot to the first waiting launch before any newer one
  can take it. Cancelling the waiting tool call removes it from the queue without taking a slot.
- Code: `core/src/subagent/limits.ts` (queue), `shared/src/subagent-limits.ts` (`readSubagentEnvCap`,
  `combineSubagentCaps`), `core/src/tool/handlers/agent.ts` (`onQueued` -> progress),
  `bootstrap/src/orvlet-protocol-v4/product-projection-bash-progress.ts`, `ui/.../renderers/agent.tsx`.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2070/README.md`.
Row 2406 executed (all pass): `pnpm exec tsx --test` on `apps/orvlet-cli/packages/core/test/subagent-limits.row2070.test.ts` (7), `agent-queued-progress.row2406.test.ts` (1), `apps/orvlet-cli/packages/bootstrap/test/subagent-queued-limit.row2406.test.ts` (1, real protocol agent with ORVLET_MAX_SUBAGENTS=1: the second background subagent is queued, its Agent row carries the waiting line, then it runs after the first), `mcp-tool-progress-projection.test.ts` (5), `packages/shared/test/subagentLimits.row2070.test.ts` (8), `packages/ui/test/agentLaunchWaiting.row2406.test.ts` (2) and `agentLaunchWaitingRender.row2406.test.tsx` (1, the real Agent renderer in jsdom shows the line).
Not run: a real Electron run with a model launching subagents.

## Runaway circuit breaker (row 3410)

Every subagent child run is guarded by one `createSubagentCircuitBreaker` instance (`@orvlet/shared/subagent-circuit-breaker`),
fed by the child's own session events and summary responses inside `runtime/methods/subagent.ts` through `subagent/circuit-guard.ts`:
- Outside compaction, `model_complete` counts a turn and its provider input/output tokens; `tool_call_scheduled` remembers the tool name and input;
  `tool_call_result` records a success; `tool_call_error` records a failure with the tool, its input JSON and the error message.
- Limits (defaults): 200 turns, 5,000,000 tokens, 30 minutes wall clock, the same failing tool input or the same error 4 times within the
  last 8 failures. `config.subagents.circuitBreaker` overrides any field, and the environment variables `ORVLET_SUBAGENT_MAX_TURNS`, `ORVLET_SUBAGENT_MAX_TOKENS`, `ORVLET_SUBAGENT_MAX_WALL_CLOCK_SEC` and `ORVLET_SUBAGENT_REPEATED_FAILURE_LIMIT` set the process-wide defaults (the config wins, and only positive whole numbers count).
Each permitted child passes the same configured limits to its children. Each run starts its own counters.
The depth limit and the shared task budget still apply.
- Before another model request leaves the child, check the completed-turn and reported-token
  counts. An answer exactly at either cap may finish. If a further step is needed, abort it
  before provider I/O and report the actual completed turns and tokens. Count provider usage
  only when it arrives. A single response may exceed the remaining token allowance and trips
  immediately when reported. Never infer tokens from the prompt text.
- Check the budget before each compaction request, including bounded sections, reductions and
  replacement requests. Each returned summary response counts once at the point of receipt,
  even if its notes cannot be used. A subsequent compact boundary's `model_complete` event
  describes the last response and must not charge it again. Keep persisted context usage unchanged.
  When an observer stops a request after its start has been recorded, close the pending
  assistant message as cancelled. A later user-directed retry gets a fresh budget.
- A wall-clock timer ticks the breaker so a child stuck inside one command trips on time too.
- On a trip the child's turn is aborted through the same `AbortSignal` the Agent tool already uses, which stops its running commands, and
  the Agent tool call fails with the concise diagnostic "Subagent paused by circuit breaker: <reason> (turns T, tokens N, running S s).
  Last failing tool: <name>." The parent model sees this and decides; nothing is retried automatically. A user stop is not a trip.
- Local and remote children share this path (the guard sits in the child runtime owner). No network, no telemetry.
