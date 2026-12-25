# Finished-work model routing (row 2759)

Orvlet picks, for a coding task on a repository, the local model, quant and engine with the best measured time to passing
tests, learned from this Mac's own finished work. The coding shoot-out (`specs/coding-shootout.md`, row 2613) is the cold
start. Nothing leaves the machine.

## Product rule

- A **route** is `{ engine, model, quant? }`. A **finished task** is `{ route, taskKind, repo, passed, secondsToPass, toolCalls,
  tokens, at, source: "finished" | "shootout" }`. `taskKind` is one of the shoot-out task ids (`fix-bug`, `add-feature`,
  `refactor`, `write-tests`, `diagnose-build`) or any label the user gives. `repo` is the resolved absolute path.
- **Choosing** (`chooseRoute`, pure): in order
  1. an explicit **override** for this task wins;
  2. then the most specific **pin** (repo+kind, repo, kind, global);
  3. then evidence, first tier with an answer: finished tasks on this repo and kind (at least 2 samples per route), finished
     tasks of this kind on any repo (at least 2), shoot-out results of this kind (at least 1);
  4. otherwise no route: the explanation says to run a shoot-out or pin a route.
  A route's score is its median seconds to passing tests over its passed tasks divided by its pass rate (so a fast but flaky
  route loses to a steady one); routes with no passed task are not eligible. Ties go to fewer tokens, then to the route key.
- **Why**: every choice carries a one-paragraph reason (source, sample count, median time, pass rate, the runner-up) and the
  ranked table, shown by `orvlet route explain` and returned in `--json`.
- **Pin / override**: `route pin` stores a pin, `route unpin` removes it, `--route <engine/model[@quant]>` on `explain` is a
  one-task override. Pins and overrides are never replaced by learning.
- **Learning**: `route record` appends a finished task; `route import-shootout <report.json> --engine E [--quant Q]` imports a
  shoot-out report as cold-start evidence; `eval --shootout --route-learn` records its results as it runs.
  History is capped at 5,000 records, oldest first.

## In the app (session runtime)

The model and store live in `@orvlet/core`; the CLI re-exports them. The runtime config carries
`finishedWorkRoutingRoot` (the parent of the CLI storage, so it is the same `<storage>/routing/finished-work.json` that
`orvlet route` reads); temporary chats and runtimes without it neither record nor consult.

- **Task kind**: `classifyFinishedWorkTaskKind` maps the user turn's text to a shoot-out id (`write-tests`, `diagnose-build`,
  `fix-bug`, `refactor`, `add-feature`) or `other`.
- **Recording** (every finished turn): the runtime watches the turn's shell results; a command classified `test` with its exit
  code is the evidence. A turn that ran at least one test command is appended as a `source: "finished"` task whose route is the
  loop model (`engine` = provider id, `model` = model id), `repo` the workspace root, `passed` = the last test run exited 0 and
  `secondsToPass` = turn start to that run's completion. A turn that ran no tests is no evidence and is not recorded. A
  turn that ends by throwing records its failed test evidence the same way.
- **Consulting**: on the first user turn of a new task, after task routing, predictive and automatic routing, the runtime calls
  `chooseRoute` for the task kind and repo over the enabled catalog models. A manual model pick, an execution-scoped model,
  subagents and any enabled predictive/automatic mode win and skip this. When it names another catalog model the loop switches
  to it with a `model_routed` event whose rule is `finished_work` and whose explanation is the route's reason (source, samples,
  median time, pass rate, runner-up) or the pin's reason. Later turns of a routed task stay on that route (`Continuing on ...`) unless the user picks a model. No evidence or pin means the session model applies unchanged.

## State ownership

The CLI owns `<storage>/routing/finished-work.json` (`{ version: 1, history, pins }`), written atomically (temporary file, rename).
There is no cloud copy. Routing never starts a model; it only names a route.

## Acceptance scenario

With two routes A (fast, flaky) and B (slower, steady) and four finished `fix-bug` tasks each on a repo, `explain` picks the
better time-over-pass-rate and says so; adding a pin changes the answer and the reason names the pin; with no history it
returns no route with the next step; shoot-out evidence is used only when no finished task answers.

Tests: `apps/orvlet-cli/packages/cli/test/finished-work-routing.row2759.test.ts`.
