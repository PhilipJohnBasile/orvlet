# Task loops: /loop, /heartbeat and /ralph

## Goal

Repeat work in the **same task** without the user sending every message:

| Command | Repeats | Next iteration | Ends by itself when |
| --- | --- | --- | --- |
| `/loop <interval> [options] <prompt>` | the prompt | a fixed delay after the previous turn ended | the iteration limit is reached |
| `/heartbeat [options] [prompt]` | the prompt (or a default check-in) | a delay the model picks within bounds | the model answers `Heartbeat done.` or the iteration limit is reached |
| `/ralph --check "<command>" [options] <prompt>` | the prompt, then the check command; a failing check is sent back | right after the check failed | the check passes (exit code 0) or the iteration limit is reached |

`/ralph` is the "Ralph loop" (repeat until a check passes). It generalizes the recipe success-check
loop (`specs/recipes.md`, "Success check") to any task and any user-typed check.

All three stop on **Stop**, on an error streak, on a usage or budget limit, when the user stops a
loop turn, and when Orvlet quits. They never change the task's permission mode, model or
approvals.

## Ownership

- **One owner:** the window's **Local Host** (`ITaskLoopService`, `packages/services/src/taskLoops`,
  RPC channel `taskLoops`). It holds every loop's state in memory, sends the prompts, runs the
  checks and publishes snapshots. The UI renders snapshots and sends commands (start, stop,
  approve check); it keeps no second copy of loop state.
- **Record construction and projections:** `taskLoopRecord.ts` defines the in-memory record
  and pure initial-record, snapshot, usage, turn-correlation and error-formatting helpers.
  `TaskLoopManager`
  remains the single mutable owner: it validates and awaits admission, creates the id and time,
  inserts the record, subscribes before sending, and applies every update and stale-owner fence.
- **Shared contract:** `task-loop-types.ts` contains type declarations only. The existing
  `task-loops.ts` public surface re-exports those types and retains runtime parsing and policy;
  the type module imports no loop parser or runtime owner.
- **Main** owns nothing here.
- **Agent runtime:** every iteration is an ordinary `sendPrompt` to the task
  (`IOrvletTaskService.sendPrompt`, trace id `loop:<loopId>:<n>`), admitted through the runtime's
  CommandInbox like a message the user typed. Owner/lease routing, stale-run defenses and admission
  order are unchanged.
- **Workspaces:** loops are offered for tasks of local workspaces (the same rule as recipes:
  `isLocalAuthoringTarget`). A remote or desktop-attached remote Host does not offer the service;
  the composer refuses with "Loops need a local project." Workspace identity in snapshots is
  `workspaceIdentity?.trim() || workspacePath`.
- **One loop per task.** Starting a loop in a task that has an active loop is refused ("This task
  already has a loop. Stop it first."). The check is repeated after the start's own awaits (rule
  test, usage read), so two starts racing for the same task start one loop. A task may keep its last finished loop's snapshot for
  history; the 50 most recent finished loops are kept in memory.
- **Lifetime:** loops live in the Host's memory only. When the Host shuts down (app quit, window
  closed) every active loop ends as `stopped` with "Orvlet closed before the loop finished." A
  loop is never resumed after a restart; the task keeps its messages.

## Commands

The commands are desktop composer app commands (like `/boost`): the `/` menu lists them when no
CLI or custom command of the same name exists (a same-named command wins), choosing one inserts
the command text, and sending runs it locally. The command text itself is never sent to the model.
They need an existing task of a local workspace; in a new-task draft the menu does not list them and
a typed command is refused with a toast ("Start the task first, then use /repair."): no task is
created and the command text is not sent. Attachments are refused ("/loop does not take
attachments."). Temporary chats are refused ("Loops are not available in temporary chats.").

Syntax (`parseTaskLoopCommand`, `packages/shared/src/task-loops.ts`):

```text
/loop <interval> [--times N] [--tokens N] [--budget $X] <prompt>
/heartbeat [--min <d>] [--max <d>] [--times N] [--tokens N] [--budget $X] [prompt]
/ralph --check "<command>" [--times N] [--timeout <d>] [--tokens N] [--budget $X] <prompt>
```

- Durations: `30s`, `5m`, `2h`, `1h30m` (seconds, minutes, hours; at least one unit).
- `/loop` interval: 10 seconds to 24 hours. The interval is the delay **after** the previous turn
  ended (fixed delay, never overlapping turns).
- `/heartbeat` bounds: `--min` default 1 minute, `--max` default 1 hour, both within 10 seconds to
  24 hours and min ≤ max. The first iteration starts right away.
- `--times N`: iteration limit. Default 100 for `/loop` and `/heartbeat`, 5 for `/ralph`; at most
  1000 (`/ralph` at most 50). The first iteration starts immediately for every kind.
- `--tokens N` / `--budget $X`: the loop budget (tokens, US dollars); see "Budget".
- `/ralph --check` is required; the command is one line of at most 2,000 characters, quoted with
  `"…"` or `'…'` when it contains spaces. `--timeout` is the check's timeout (default 10 minutes,
  10 seconds to 1 hour).
- The prompt is required for `/loop` and `/ralph` (at most 20,000 characters). `/heartbeat`
  without a prompt uses "Check on the work in this task and continue it if something needs to be
  done."
- An invalid command is refused with the reason in a toast and nothing is started, for example
  "/loop needs an interval like 30s, 5m or 1h.", "The interval must be between 10s and 24h.",
  "/ralph needs a check command: /ralph --check \"npm test\" <prompt>."

## Iterations

- Iteration `n` (1-based) sends one prompt with trace id `loop:<loopId>:<n>`. Its turn is
  followed by the task's turn starts and terminal outcomes, correlated exactly as recipe runs are:
  a terminal outcome belongs to the loop only when it ends the most recently started turn and that
  turn's input id is the loop's current input id. A turn the user starts is never counted.
- `/loop` sends the prompt as typed. `/heartbeat` wraps it:

  ```text
  <heartbeat iteration="3" time="2026-09-26T10:15:00.000Z">
  <instructions>
  <prompt>
  </instructions>
  End your reply with one line "Next check-in: <duration>" (between 1m and 1h, for example
  "Next check-in: 1m"), or "Heartbeat done." when nothing is left to do.
  </heartbeat>
  ```

  After the turn the Host reads the task's last assistant text (`readSessionMessages`, the last
  assistant message, synthetic parts left out) and takes the **last** `Next check-in: <duration>`
  line (case-insensitive). The delay is clamped to the bounds. Without a valid line the delay is
  the minimum bound when the reply could not be read, else 5 minutes clamped to the bounds.
  `Heartbeat done.` (a line by itself, case-insensitive) finishes the loop (`finished`, "The agent
  said the work is done."). The model's text never changes bounds, budgets or permissions.
- `/ralph` sends the prompt as typed for iteration 1. After each successful turn the Host runs the
  check (see "Ralph check"). Exit code 0 finishes the loop (`passed`). Otherwise, if the limit is
  not reached, iteration `n+1` sends:

  ```text
  The check failed (iteration 2 of 5).
  Command: npm test
  Exit code: 1
  Last output:
  <last 4,000 characters>
  Fix the cause so the check passes. The check runs again when you finish.
  ```

  and when the limit is reached the loop ends as `check-failed`.
- **Busy task.** When an iteration is due while another turn of the task runs (the user sent a
  message), the loop waits ("Waiting for the task to finish its current turn") and sends as soon
  as that turn ends. It never queues behind the user's turn.

## Snapshot

```ts
interface TaskLoopSnapshot {
  loopId: string; kind: "interval" | "heartbeat" | "ralph";
  taskId: string; workspaceKey: string; workspacePath: string; workspaceIdentity?: string;
  prompt: string;
  status: "running" | "waiting" | "waiting-for-task" | "waiting-for-approval" | "checking"
        | "check-approval" | "passed" | "finished" | "check-failed" | "stopped" | "failed";
  iteration: number; maxIterations: number;
  intervalMs?: number; bounds?: { minMs: number; maxMs: number };
  nextRunAt?: number;          // epoch ms while waiting
  errorStreak: number;
  budget?: { tokens?: number; costUsd?: number };
  spent?: { tokens: number; costUsd: number | null };
  check?: { command: string; timeoutMs: number; sandbox?: string };
  history: TaskLoopIteration[]; // at most 50, oldest dropped
  stopReason?: string;          // English sentence for final states
  startedAt: number; updatedAt: number;
}
interface TaskLoopIteration {
  n: number; startedAt: number; endedAt?: number;
  outcome?: "succeeded" | "failed" | "stopped";
  error?: string; nextDelayMs?: number;
  check?: { exitCode: number | null; timedOut: boolean; outputTail: string; durationMs: number };
}
```

Active statuses: `running`, `waiting`, `waiting-for-task`, `waiting-for-approval`, `checking`,
`check-approval`. The others are final.

## Stop conditions

Checked in this order after every turn, and whenever the named event happens:

1. **Stop** (the header button, or `stopLoop`): the timer is cleared, a running check is
   terminated (process group, as for recipe checks), status `stopped`, "You stopped the loop." The
   turn that is running keeps running; the user stops it with the composer's Stop.
2. **The user stops a loop turn** (terminal outcome `stopped` or interrupted): `stopped`, "The turn
   was stopped."
3. **Usage limit:** a loop turn fails with a rate-limit, quota, billing or budget error (a
   `task_error` code `model_rate_limited`, `rate_limited` or `error_max_budget`, or an error text
   matching rate limit, quota, usage limit, insufficient credit/balance/funds, billing or budget
   exceeded): `failed`, "Stopped: the provider reported a usage limit (<error>)." No retry.
4. **Error streak:** 3 consecutive failed loop turns (or failed sends): `failed`, "Stopped after 3
   failed iterations in a row: <last error>." A successful turn resets the streak.
5. **Budget:** see below: `stopped`, "Stopped: the loop's token budget (N) is used up." /
   "…cost budget ($X)…".
6. **Iteration limit:** `/loop` and `/heartbeat` end `finished` ("Finished N iterations."), `/ralph`
   ends `check-failed` ("The check still fails after N iterations.").
7. **Task gone:** a send fails because the task no longer exists: `failed` with the error.
8. **Host shutdown:** `stopped`, "Orvlet closed before the loop finished."

## Budget

A loop with `--tokens` or `--budget` reads the task's recorded usage
(`IOrvletTaskService.getTaskTokenUsage`: the sum of input and output tokens of every recorded
request of the task and of every subagent below it — the result's `agents` list, up to 16 levels —
and the sum of their priced `costUsd`; an older Host without `agents` gives the task's own serving
`models`) when it starts and after every turn. Input tokens are the provider's total prompt tokens
as the AI SDK reports them: for the Anthropic and OpenAI adapters they include cache reads and
cache writes at full weight (the budget counts tokens, not discounted cost); an OpenAI-compatible
server that reports cached tokens outside `prompt_tokens` is counted as it reports them. The result's top-level `totalTokens` is not used: it describes the latest context (the
newest prompt plus the outputs), not cumulative usage, so a loop whose turns each send a similar
prompt would never see it grow; an older Host without the per-model list falls back to it. Spent = current − start. This counts everything the task used
since the loop started (including a message the user sent meanwhile, titles and compaction), so it
never undercounts the loop. When spent ≥ a limit the loop stops before the next iteration. A cost
budget with only unpriced models counts nothing (`costUsd` stays `null`; the header shows "cost
not priced"), so a token budget is the reliable limit for local models. When a budgeted loop cannot
read usage, it stops ("Stopped: the budget could not be checked (<error>).") instead of running
unbounded (fail closed).

## Permissions (no escalation)

- A loop prompt carries no mode, model, tool allowlist or permission field: `sendPrompt` is called
  with `taskId`, `traceId`, `content` and `clientMode` only. The runtime applies the task's
  **current** permission mode and rules to every tool call of every iteration, exactly as for a
  typed message. A mode change by the user applies to the next tool call: the composer's mode is
  otherwise sent with the user's next message, so while a loop is active in the task a choice in the
  mode menu (a permission mode, or Plan mode on/off) is also applied to the task at once
  (`switchCollaborationMode`, `loopRuntimeModeForSwitch` in `packages/ui/src/task-loops/taskLoopModel.ts`).
  Without this, loop turns would keep the mode of the last message the user sent even after the
  menu shows a lower one.
- A loop never answers a permission request or question, never changes the mode, and never grants
  Full access.
- **Pending approvals pause the loop.** When a loop turn asks for approval (a `permission_request`
  or `elicitation_request` of the loop's input; the Host's stream usually delivers these without an
  input id, so one without an input id counts while the loop is `running`, when its turn is the only
  one; the task list's `pendingInteraction` summary is a second signal) the status is
  `waiting-for-approval` ("Waiting for your approval in this task") until the matching response
  arrives. No timer runs while a turn is
  open, and the next delay starts only after the turn ends, so nothing is sent while the user has
  not answered. The approval notification and the sidebar indicator are the usual ones
  (`specs/tool-approvals.md`).

## Ralph check

The check is a shell command the user typed. It follows the same approval rules as the agent's
Bash tool, evaluated by the Host before **every** run:

1. **Plan mode** (`plan`, read from the task's `mode` config option): refused at start ("Ralph
   loops need a mode that can make changes; the task is in Plan mode.") and, when the mode changed
   to Plan meanwhile, the loop stops before the check (`stopped`, same sentence).
2. **Project rules** (`testProjectPermissionRules`, the runtime's own Bash rule policy in the order
   deny, ask, allow; `specs/tool-approvals.md`, "Rule reasons and the rule tester"):
   - `deny`: refused at start ("A project rule denies this command: <rule>."); the loop stops if a
     deny rule appears later.
   - `ask`: the loop pauses before each check in `check-approval`; the header shows the command
     with **Run check** and **Stop**. Nothing runs until the user presses Run check. Pressing it
     approves that one run after the mode and rules are decided again: a deny rule or Plan mode
     that appeared while the loop waited stops the loop instead of running the check.
   - `allow`: runs without asking.
   - none: the permission mode decides. In Full access (`yolo`) the check runs. In every other mode
     the Bash tool would ask, and the start dialog is that question: it shows the exact command,
     where it runs and the limits, with **Start loop** and **Cancel**. Starting approves this exact
     command for this loop only; it is not stored as a rule and does not apply to the agent's own
     Bash calls.
3. If the rule tester cannot be reached, the check is treated as `ask`.

The check runs like a recipe check (`runSuccessCheck`, `resolveCheckSandbox`): in the project root,
`$SHELL -c`, stdin closed, own process group behind the parent-death watchdog, **always inside the
command sandbox** (the project's sandboxed mode and network setting, else Workspace write with
network off; never unconfined, also in Full access), with its timeout. When no sandbox can be
enforced the loop ends `failed` with the reason. Output up to 1 MiB is kept; the last 4,000
characters go to the history and the follow-up. Output is not written to logs.

### Named verification stages

A Ralph loop can verify the work with up to four named stages that must all pass before the task
counts as done (for example lint, then tests, then a runtime smoke check):

```text
/ralph --check "lint: pnpm lint" --check "test: pnpm test" --check "smoke: ./scripts/smoke.sh" <prompt>
```

- `--check` may be given 1–4 times. A value that starts with a name, a colon and a space
  (`name: command`, the name 1–20 characters of lower-case letters, digits and `-`, starting with a
  letter) names the stage; otherwise the stage is called `check` (or `check 1`, `check 2`, … when
  there are several). Names must be unique ("Each stage needs its own name."). Each command follows
  the one-line and 2,000-character limits of a single check; `--timeout` applies to each stage.
- One stage is exactly the single check above (`check: { command, timeoutMs }`). With several,
  `check.stages` holds `{ name, command }` in order and `check.command` is the display form
  `lint: pnpm lint · test: pnpm test`, which is also what the start dialog approves.
- **Approval** is decided per stage with the rules above, before every run: a deny rule or Plan
  mode for any stage stops the loop, an `ask` rule for any stage pauses in `check-approval`
  (**Run check** approves that run of all stages), and the start dialog lists every stage command
  and approves exactly those commands for this loop.
- **Run.** After a successful turn the stages run one after another, each like a single check (the
  same sandbox, process group and timeout). The first stage that fails or times out ends the run;
  later stages are `not-run`. The iteration's history entry keeps `check.stages: [{ name, status:
  passed | failed | timed-out | not-run, exitCode?, durationMs? }]` and the failing stage's exit code
  and output tail in `check`. All stages passing finishes the loop (`passed`, "All 3 verification
  stages passed after 2 iterations.").
- **Follow-up** after a failing stage names it:

  ```text
  The test stage failed (iteration 2 of 5).
  Stages: lint passed, test failed, smoke not run.
  Command: pnpm test
  Exit code: 1
  Last output:
  <last 4,000 characters>
  Fix the cause so every stage passes. The stages run again when you finish.
  ```

- The details panel lists the stages and, per iteration, each stage's result.

## Interface

- **Task header chip** (top left of the task pane, next to the workspace badge): an icon, the kind
  and progress, and the next run time, for example "Loop · 2/3 · next 10:15:30", "Heartbeat · next
  check-in 10:25", "Ralph · 2/5 · checking", "Loop · waiting for your approval". It has **Stop**
  while the loop is active. After a final state it shows the result ("Ralph · check passed") with a
  close button that hides it until the next loop.
- **Details** (the chip opens a panel above the composer): the prompt, the check command and
  sandbox, budget and spent, and the iteration history (n, start time, duration, outcome, the
  check's exit code with **Show output**). For `check-approval` the panel has **Run check**.
- A final state also shows a toast once while the task is open.
- `/ralph` opens the start dialog described above before anything is sent; `/loop` and
  `/heartbeat` start at once and show a toast "Loop started: every 30s, up to 3 iterations."

## Interface contract

```ts
interface ITaskLoopService {
  startLoop(request: StartTaskLoopRequest): Promise<TaskLoopSnapshot>; // refusals throw English errors
  stopLoop(params: { loopId: string }): Promise<TaskLoopSnapshot | null>;
  approveCheck(params: { loopId: string }): Promise<TaskLoopSnapshot | null>;
  listLoops(ref?: { workspacePath: string; workspaceIdentity?: string }): Promise<TaskLoopSnapshot[]>;
  describeCheck(request: DescribeRalphCheckRequest): Promise<RalphCheckPreflight>; // mode, rule, sandbox
  readonly onDidChangeLoop: Event<TaskLoopSnapshot>;
}
```

`StartTaskLoopRequest` carries the parsed command (kind, prompt, interval or bounds, limits,
check) plus `taskId`, `workspacePath`, `workspaceIdentity` and, for `/ralph`,
`approvedCheckCommand` (the exact command the user confirmed). The Host re-validates everything:
bounds, local workspace, one active loop per task, and for `/ralph` the mode and rules; a command
that needs the start dialog's approval is refused unless `approvedCheckCommand` equals it.

## Failure semantics

- A send that throws counts as a failed iteration (error streak); the loop keeps its timer.
- A check that cannot start ends the loop `failed` with the reason.
- Timers are cleared on every final state; nothing is sent after a final state (a late turn
  outcome of a finished loop is ignored).

## Verification

- `packages/services/test/taskLoopCommands.test.ts`: command parsing, durations, bounds, heartbeat
  reply parsing, usage-limit classification (helpers in `packages/shared/src/task-loops.ts`).
- `packages/ui/test/taskLoopDraftCommands.test.tsx`: a loop command typed in a new-task draft is
  blocked with the toast and starts nothing; a same-named CLI command still wins.
- `packages/ui/test/taskLoopModeSync.test.ts`: the mode a composer choice applies to a task with an
  active loop (permission modes, Plan mode on and off).
- `apps/orvlet-cli/packages/bootstrap/test/session-messages-protocol.test.ts`: `session/messages`
  returns protocol messages the Host's strict schema accepts (the heartbeat reads its reply this way).
- `packages/services/test/taskLoopManager.test.ts`: interval loop with fake timers runs N iterations
  and finishes; Stop (also while the budget is being read: the loop stays stopped and is never
  finished again or rescheduled); error streak; usage-limit stop; token budget stop; approval pauses the loop
  (no send while `waiting-for-approval`); prompts carry no mode or permission fields and the loop
  never answers or changes permissions; busy task waits; heartbeat delay parsing and `Heartbeat
  done.`; Ralph: fail, fail, pass across iterations with history; budget stop; ask rule pauses
  before the check; deny rule and Plan mode refuse; `disposeAll` stops; named stages run in order in
  the sandbox, the first failure stops the run and the follow-up names it, all passing finishes; a
  deny rule on one stage refuses the loop, an ask rule on one stage pauses all, the dialog approves
  exactly the listed stages and tampered stages are refused.
- `packages/services/test/taskLoopCommands.test.ts` also parses 1–4 `--check` stages (names, the
  unnamed single check, duplicate names, the stage limit) and the stage follow-up.
- Real app (isolated profile, scripted local model): a `/loop` of 3 iterations finishing, a `/ralph`
  fixing a failing test in a scratch repository.


## Repair from an observed failure

`/repair --check "<command>" [--times N] [--timeout <d>] [--tokens N] [--budget $X] <prompt>`
uses the existing Ralph dialog, manager, permission decisions and sandboxed success-check runner.
It is local, refuses temporary chats and attachments, and never selects a provider, model, mode
or tool approval. The default five and maximum fifty iterations count agent turns. Before the
first turn, the manager runs the exact confirmed verification stages, in their original order,
with their original timeout. A live runtime boundary read observes the existing conversation log
epoch, branch generation and Core foreground/queued state. A busy task is refused before the
initial check. Every source read/check receipt and prompt retains that exact epoch/branch; a
foreign task turn stops and cancels repair. A passing initial check ends with zero agent turns. A failed check
feeds the ordinary configured task the user's prompt and the observed command, exit status,
stdout and stderr tails. Unrun stages stay explicit. The follow-up also names the folder the check
runs in (the receipt's `workspacePath`): "The check runs in: <folder>. Make the fix there; files
written elsewhere, such as this task's scratch folder, are not seen by the check." A task can have
a scratch folder outside the project (specs/task-scratch.md), and a real local model
(Qwen3-8B-4bit, row 1456, 2026-10-21) otherwise wrote the requested file there on every turn. After successful agent turns the same
checks run again; failing agent turns retain Ralph's error, budget and iteration limits.

An explicit project Ask rule pauses before the initial check and every later check. Starting the
dialog approves only its exact command for this loop; it does not override Ask, Deny, Plan mode,
sandbox availability or later changes. Stop stays reachable while initial history or the check is
pending. It immediately aborts the owned check through the existing runner's cancellation support
and prevents every subsequent check, retry, agent prompt or status resurrection. A request sent
before Local Host Stop is ordered before Stop and may finish, including first-prompt preparation.
An immutable observation already dispatched may persist for that same CLI owner. Stop does not
revoke a remote commit or stop an already-sent task turn; the repair UI says: "Stop new repair work.
A request already sent to the task may finish." An input refusal stops repair instead of retrying
it into a busy task. The task's ordinary tool approvals remain unchanged.

The Local Host remains the only run owner. Repair adds immutable typed `runtime/repair_receipt`
facts to the task's existing encrypted `session_entry` store: run start, each completed check,
and terminal outcome when the owner can still persist it. A terminal write failure is shown in
the snapshot, without retrying or replaying it; stored history without that fact remains interrupted.
A typed `repairReceiptAppended` ACK is returned only after the guarded writer completes;
a bare admitted/queued/noop ACK is never used as persistence evidence.
Every append uses the admitted v4
`appendRepairReceipt` command; it is unavailable to renderer/remote RPC command callers. The
native handler rechecks the live session record and canonical workspace before and after its
awaits. The store executes its final current-record guard after storage-key acquisition and
immediately before synchronous insert-once SQL. The SQL checks the persisted task directory
and workspace identity plus persisted conversation branch generation atomically. The existing
normal task `sendPrompt` path carries the same typed repair boundary through v4. It acquires
Core's existing idle-only promotion lease, refuses held/guide/queued input rather than forcing
it, and rechecks the original record/epoch/branch synchronously after app input preparation,
immediately before Core's require-idle admission. It cannot preempt or steer a foreign turn.
The existing v4 `handlers/repair-receipts.ts` contains the synchronous repair assertion factory
and idle-only lease refusal/acquisition helper. `session-flow.ts` retains the acquired flag,
all awaits and the normal release/finally path. The factory checks Host fencing only when the
assertion runs; both original synchronous owner checks remain at the same admission points.
Every explicit append has an ordinary fresh admitted command ID and retains its canonical immutable
receipt ID. Thus identical facts reach insert-once SQL and are idempotent, while conflicting receipt
IDs cannot be hidden by a cached command ACK. Another task/workspace or a retired CLI record,
epoch or branch is refused. Already-dispatched same-owner facts remain bound to their original
run ID; completion cannot mutate a replacement Local Host loop or dispatch further work. No generic
upsert, schema migration, second queue, cancellation owner or second runner is introduced. A
discarded client response is not remote cancellation. Already observed immutable facts remain
inert and cannot authorize continuation.

Receipts preserve bounded observed output and explicit truncation flags. Source observations
come from a fresh public Git service refresh for the repository summary and staged/unstaged
changes, plus the current branch observation, before and after a check. They are timestamped observations, not a complete source-byte
fingerprint; detached/unavailable revisions and failures are explicit. Tool observations are
only the actual shell and spawned sandbox/watchdog executable paths produced by the existing
runner. Digests of the whole source tree, shell and commands' resolved tools remain unavailable;
a HEAD hash alone never qualifies all source bytes. Private output is stored locally, never
logged or uploaded. Command output remains untrusted task input, not permission authority.

The read-only `conversationRepairReceiptsV4` query reads the existing store with canonical
workspace validation, including after restart, without activating a task, loading a model or
resuming a loop. History is inert: an unterminated run means interrupted, not passed or active.
No active lease, timer, approval, command or turn is reconstructed from receipts. `/ralph`
retains its existing first-agent-turn behavior and in-memory-only history.

Verification must cover initial pass without an agent, initial failure with original observations,
Ask/Deny/Plan/Stop and stale completion, iteration/budget limits, failed receipt persistence,
Stop across deferred start/check append and first-prompt preparation (only already-dispatched work
may finish, with no continuation or resurrection), strict protocol validation and admission,
insert-once conflicts/current-owner replacement during key acquisition, and database reopen
without a new turn. Existing Ralph regressions retain
all original assertions. Source controls do not establish real provider, Electron, offline or
restart product acceptance; those gates remain separately required.
