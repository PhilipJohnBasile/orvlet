# Programmatic tool calling (RunCode)

## Goal

Some work needs many small tool calls whose intermediate results the model does not need to see:
grep for a symbol, read the five files that match, count something in each and report a table.
Each round trip through the model costs a request and puts every intermediate result into the
context. `RunCode` lets the model write one short JavaScript or TypeScript program that calls the
session's tools itself; only what the program prints or returns goes back to the model.

Nothing in this feature adds a capability. A program can do exactly what the model could do with
the same tool calls, one by one, under the same approvals.

## The tool

`RunCode` is a built-in tool.

- **Input.** `code` (the program, at most 100,000 characters), `description` (what the program
  does in a few words; shown on the tool row) and `timeout_ms` (1,000–300,000, default 60,000).
- **Language.** JavaScript, or TypeScript whose types are removed before it runs (the program is
  not type-checked). The program is the body of an async function: top-level `await` and `return`
  work. `import`, `require` and `export` are not available.
- **Globals.** The standard ECMAScript built-ins (`JSON`, `Math`, `Map`, `Promise`, `RegExp`, …),
  `print(...)` and `console.log/info/warn/error/debug(...)` (all write to the program's output),
  and `tools`. There is no `process`, `require`, `fetch`, `Buffer`, file system, network, timers,
  `eval` or `new Function` (code generation from strings is disabled). Program state does not
  persist between RunCode calls.
- **The tool SDK.** `tools` has one async function per tool the program may call, named exactly as
  the tool (`await tools.Read({ file_path: "/abs/a.ts" })`, `await tools.Grep({ pattern: "TODO",
  output_mode: "files_with_matches" })`, `await tools.mcp__github__search_issues({ q: "bug" })`).
  The argument is the same input object the tool's schema describes. A call resolves to the text
  the model would have received from that tool (text blocks joined with blank lines; an image is
  replaced by `[image]`). A call that fails, is denied or is refused rejects with an `Error` whose
  `name` is `ToolError`, whose `message` is the tool's error text and whose `tool` is the tool name,
  so `try`/`catch` works. `tools.$names` lists the callable tools; `tools.$describe(name?)`
  returns the generated TypeScript declaration of one tool (or of all), built from the tools'
  input schemas. Using a name that is not callable throws immediately with the list of callable
  tools.
- **Result.** The program's printed output, then its return value (a string as is; anything else
  as indented JSON), then a line listing the tool calls it made (`Tool calls: Grep ×1, Read ×3
  (1 failed)`). A program that prints nothing and returns nothing reports that. The model sees at
  most 30,000 characters: longer output keeps the first 10,000 and the last 20,000 characters with
  a note of how much was left out. Inside the program at most 1 MB of output is kept; later output
  is dropped and the result says so.
- **Errors.** A syntax error, an uncaught exception, a timeout, Stop or the program's process
  ending unexpectedly makes the RunCode call fail. The failure text carries the error (with the
  line in the program where TypeScript or V8 reports it) and the output printed before it.

## Persistent kernels

A program can run in a **kernel**: a contained program process that stays alive between RunCode
calls of the same session, so later cells see what earlier cells computed (an eval kernel, like a
notebook).

- **Input.** `kernel` (a name, 1–32 characters of letters, digits, `-` and `_`) runs the program
  in that kernel of the session, starting it on first use; `reset_kernel: true` ends the kernel
  first and starts a fresh one. Without `kernel`, RunCode behaves as before (one process per call).
- **State.** Every cell of a kernel runs in the same V8 context: values stored on `globalThis`
  (for example `globalThis.rows = await …`) and the functions defined there are there in later
  cells. Local `const`/`let` of a cell stay local (a cell is still the body of an async function).
  `tools` is rebuilt for every cell with the tools offered to that step, so a cell can never call a
  tool the model was not offered for the step that ran it.
- **Isolation, approvals and limits are unchanged**: the same process command (Node permission
  model, no code generation from strings, 256 MB heap, Seatbelt with no network and no file
  writes), the same context without Node APIs, every tool call through the executor with its
  approvals, and the same per-cell time limit, wall-clock limit, output limit and call limits.
- **Lifetime.** A kernel ends when a cell times out, is stopped, exceeds a limit or breaks the
  protocol (its state is lost, and the result says "The kernel ended; its state was lost."); after
  15 minutes without a cell; with `reset_kernel`; and when the agent process exits (the kernel's
  stdin closes and it exits; the parent-death watchdog is not needed because the kernel is a direct
  child that exits on end of input). The session's kernels end at once when the session closes.
  A session has at most 3 kernels (the least recently used one ends when a fourth starts); cells of
  one kernel run one at a time (a second cell waits).
- **Failures below JavaScript.** A cell that exhausts the 256 MB heap or crashes V8 ends the
  process, and with it the kernel and all its state; the result reports the failure and says the
  kernel ended, and the next cell starts a new kernel. A cell's own changes to its context persist
  like any other state, including replaced built-ins (`JSON.stringify = …`): they affect only this
  kernel's later cells, whose tool calls are still checked by the executor; `reset_kernel` clears
  them.
- **Result.** Like any RunCode result, plus a first line `Kernel <name>: cell <n>` (and `(new)`
  on the first cell or after a reset) so the model knows whether its earlier state is there.
- **Python.** There is no Python kernel: a Python process cannot be kept from reading the user's
  files the way Node's permission model keeps the JavaScript kernel from them, so it would bypass
  the secret-file guard. Programs that need Python-like work use JavaScript.

## Which tools a program may call

- The tools offered to the model for the step that produced the RunCode call (the same offered
  set the executor already checks, `specs/tool-approvals.md` "Only offered tools run"), minus the
  tools a program never runs:
  - RunCode itself, ToolSearch, the subagent tools (Agent, Task, SendMessage,
    RespondToCoordinator), Skill, AskUserQuestion, EnterPlanMode and ExitPlanMode, the workflow
    tools, MarkChapter, SuggestTask and DismissSuggestedTask, the actor tools (`submit_result`,
    `escalate`), Browser Use (`js`, `mcp__node_repl__js`) and Computer Use (`computer_use_*`);
  - any tool that requires user interaction or ends the turn when it succeeds, and any tool that
    is hidden from the model.
- A deferred tool (tool search) that is part of the offered set is callable by its exact name, as
  it is for the model.
- When the RunCode call itself carries no offered set (a call the runtime makes itself), the tools
  visible to the model are used instead; never the whole registry.

## Every call goes through the executor

- Each `tools.X(...)` call is an ordinary tool call executed by the session's tool executor, with
  the offered set above. The offered-tool gate, input validation, `PreToolUse`/`PostToolUse`/
  `PostToolUseFailure` hooks, the permission service (modes, project rules, secret files, Full
  access), approval prompts, the command sandbox, result budgets and background-task tracking all
  apply exactly as for a model call. There is no bypass and no second execution path.
- A nested call has its own tool call id, `<RunCode call id>:<n>`. Its approval prompt reads like
  any other prompt for that tool ("Allow Orvlet to run a shell command?"); nested calls are not
  drawn as separate rows in the transcript, and the RunCode result lists them.
- At most 4 nested calls run at once (more wait in order) and at most 200 per program; the 201st
  rejects with a `ToolError`.
- The program's own time limit (`timeout_ms`) counts only the time the program runs: the time it
  waits for a nested call (including an approval prompt) is not counted. Each nested call keeps its
  own timeout.
- A program keeps running while its nested calls wait, so the paused limit alone would let it use
  the CPU for as long as an approval prompt stays open. A second, wall-clock limit therefore ends
  every program at `timeout_ms` plus 10 minutes after it started, whatever it is waiting for
  (`PROGRAM_WAIT_ALLOWANCE_MS`). The error says "The program ran longer than N ms in total,
  including M ms of waiting for tool calls."; an approval still open at that moment is withdrawn
  with the program.

## Isolation

The program is model-written code. It is contained so that the only way it can affect anything is
through `tools`:

- It runs in a separate process: the app's own Node runtime (`process.execPath`, with
  `ELECTRON_RUN_AS_NODE=1` in the desktop app) with an empty environment, Node's permission model
  (`--permission`: no file system access, no child processes, no workers, no native addons, no
  WASI, no inspector), `--disallow-code-generation-from-strings` and a 256 MB heap limit.
- On macOS the process additionally runs under a Seatbelt profile (`sandbox-exec`) that denies all
  network access and all file writes. If `sandbox-exec` is missing, RunCode fails with an
  explanation instead of running without it.
- Inside that process the program runs in a fresh V8 context that contains only the ECMAScript
  built-ins and the SDK, created from inside the context; no object or function of the process's
  own realm is placed in it, so the Node APIs of the process are not reachable from the program.
  The process talks to the agent over stdio (one JSON object per line).
- The process is killed (SIGKILL) when the program finishes, times out, exceeds a limit, sends an
  invalid message or when Stop is pressed.

## Stop

Stop aborts the RunCode call: the program's process is killed at once, nested calls in flight are
cancelled through their own cancellation, and the call ends as cancelled. Nothing keeps running
after Stop.

## Where RunCode is offered

- Full prompt size only. Compact and Minimal do not offer it: its description and the program
  results would not fit their budgets (`specs/provider-neutral-models.md` "Prompt size"). A model
  set to Full gets it.
- Not in plan mode (RunCode is not read-only, so plan mode refuses it).
- Main sessions and subagents whose tool list includes it. A tool allowlist or disallowlist
  (agent profiles, `toolDisallowlist`) applies to RunCode like to any tool.
- Not registered in the single-file CLI executable, which has no separate Node runtime to start.
- RunCode itself needs no approval (it has no effect of its own); every nested call is approved on
  its own.

## Tests

- `apps/orvlet-cli/packages/core/test/run-code.test.ts`: SDK generation from schemas; excluded
  tools; a program that greps and reads through a real executor; offered-tool gate inside a
  program; a denied nested call rejects with `ToolError`; hooks see nested calls; timeout excluding
  tool wait; the wall-clock limit ends a program that computes while a call waits; Stop kills the
  process; output limits; no `process`/`require`/`fetch`/`Function` in
  the program; TypeScript input.
- `tests/standalone-prompt-profile.test.ts`: Compact and Minimal do not offer RunCode.
