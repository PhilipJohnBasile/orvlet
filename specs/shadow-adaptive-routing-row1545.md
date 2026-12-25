# Shadow-first bounded adaptive model routing (row 1545)

## Goal

Per-task model routing (`specs/model-routing-and-review-loops.md`) is static: the lead, planner and
editor rules decide the model of every step. This document adds an **advisory policy** that ranks
the same admitted models from what the task has observed so far, and a controlled way to evaluate
it before it may change anything:

| Arm | What the policy may do | Authorized actions |
| --- | --- | --- |
| `static` (no `adaptive` part) | Nothing; it is not evaluated. | The static rules. |
| `shadow` | Rank the admitted models at every decision point and record the ranking. | Exactly the static rules. |
| `route` | Choose the step's model among the admitted, valid models from the static prior and the task's verified outcomes. | The policy's model for the step; everything else static. |
| `full` | `route`, plus repair escalation: after a step whose tool calls failed it may prefer another admitted model for the next step. | As `route`, with repair escalation. |

A **decision point** is the start of every model step of a routed main-session turn: the place where
the static rules are applied today (`applyTaskRouteForStep`), with the same exclusions (an
execution-scoped turn, a repeated step, a refusal retry or confidence handoff in progress). The
static choice is the static rules' model, or the task's own model when they name none.

Shadow comes first: `route` and `full` need an explicit promotion by the user. Nothing here adds a
model, a provider, a tool, an approval or a request the user did not already configure for the task.

## Ownership

The task's agent runtime owns the setting and every decision, exactly like the rest of the task's
routing: `setTaskRouting` is admitted through `CommandInbox` like every command, the runtime
validates it against its live model catalog, persists it as the session entry `runtime/task_routing`
and applies it at step start (`applyTaskRouteForStep`). The Local Host only forwards the command; the
renderer only edits and displays it. There is one generation and effects owner (the turn loop); the
policy is a pure function the turn loop calls and never sends a request, runs a tool or writes a file.

```text
setTaskRouting ─> CommandInbox ─> runtime (validate, persist runtime/task_routing)
step start ─> static route (selectTaskRoute) ─┐
            └> admitted candidates + mask ─> rankAdaptiveRoute (pure) ─> decision record
                                               │  shadow: static action, record only
                                               └  route/full: policy action, bounded
```

## The setting

`TaskRouting.adaptive` (`@orvlet/shared/task-routing`, strict, optional):

```ts
interface AdaptiveRoutingSetting {
  arm: "shadow" | "route" | "full";
  maxSwitchesPerTurn: number;          // 1–4, default 2
  promotion?: { confirmed: true; at: number; note?: string }; // note ≤ 300 characters
}
```

- `shadow` needs at least one admitted model besides the task's own model (a lead, planner or
  confidence-handoff model); otherwise there is nothing to rank and the command fails with
  `fault.taskRouting.adaptiveNoCandidates`.
- `route` and `full` need `promotion.confirmed: true`; without it the command fails with
  `fault.taskRouting.promotionRequired`. The Routing and review dialog offers them only after the
  user ticks **I reviewed the shadow results and want the policy to choose models** and shows the
  task's shadow summary (decisions recorded, how many agreed with the static rules) next to it.
- Removing the part (or saving routing without it) returns the task to `static` at the next step.
- Subagents, workflow actors and execution-scoped turns are never routed, adaptively or otherwise.

## Admitted candidates, validity mask and budgets (deterministic authorization)

At a decision point the runtime builds the candidate list in a fixed order: the task's own model
(rule `editor`), then the lead, planner and confidence-handoff models of the stored routing, without
duplicates. These are the only **host-admitted choices**: the policy can rank nothing else. Each
candidate is then masked, and a masked candidate can never be chosen:

- `unavailable`: the model cannot be built from the live catalog now (removed, disabled).
- `stale`: the decision was computed for a routing revision that is no longer the stored one (the
  setting changed while the step was being prepared). The revision is a hash of the stored routing.
- `budget`: choosing it would switch models after the turn already used `maxSwitchesPerTurn`
  adaptive switches, or the turn reached its profile's tool step limit (`toolStepLimitReached`);
  the only valid choice is then to stay on the current model.
- `lead-locked`: during a lead turn every step stays on the lead model (the static rule is binding
  for lead turns, so the lead count and its persistence stay unchanged).

If no candidate is valid, the decision is the static route and the record says why.

## The policy (pure, deterministic)

`rankAdaptiveRoute(input)` in `packages/shared/src/adaptive-routing.ts` takes the candidates with
their masks, the static choice, the step's features (step index, plan mode, whether the previous
step made tool calls and how many of them failed, consecutive failed steps) and the task's outcome
statistics per model (verified step outcomes, see below), and returns every candidate with a score
and reasons, sorted by score, then by the static choice, then by candidate order. The same input
always gives the same ranking; there is no randomness, clock or I/O. The score is:

- `+1` for the static rule's model (the prior; verified evidence can outweigh it);
- `+2 × (successes + 1) / (successes + failures + 2) − 1` from the model's verified step outcomes;
- `+1.5` in `full` arm when the previous step's tool calls failed and the candidate is not the model
  that just failed (repair escalation);
- `−0.25` per consecutive failed step already spent on the candidate in this turn.

## Verified outcomes, false success and recovery

- A step's outcome is known only at the start of the next step of the same turn: `failed` when any
  of its tool results is an error, `ok` when it made tool calls and none failed. A step without
  tool calls (a final answer) has no verified outcome; the model's own claim of success is never
  counted.
- Statistics per model are kept in the session entry `runtime/adaptive_routing` (version 1, upsert):
  the last 200 decision records and the per-model counts. Only resolved records count.
- A decision is recorded before the step's request. If the process stops before the next step (a
  crash, a stop, a restart), the record keeps `outcome: "unresolved"`; it is never resolved later,
  never counted and never causes anything to run again. Recovery re-reads the entry and continues
  with the next user turn; it does not replay a step, a tool call or a switch.

## Decision records and display

Each record: `{ at, turn, step, arm, revision, staticModel, chosenModel, ranking: [{ model, score,
masked? }] (≤ 6), applied: boolean, reason?, outcome?: "ok" | "failed" | "unresolved" }`. Model
references are provider and model ids only; no prompt, message or tool content is stored. The
snapshot publishes `config.taskRouting.adaptiveSummary` (`{ decisions, agreements, applied,
resolved }`) and every applied switch is announced with the existing `model_routed` event and
timeline marker (rule `adaptive`, "Adaptive route: <model>"). Shadow decisions publish no marker.

## Paired equivalence (static vs shadow)

For the same task, prompt, workspace and model sampling (temperature 0 and a fixed seed), the
shadow arm must produce the same authorized actions as the static arm: the same sequence of model
requests (model id, messages and tools), the same tool calls with the same arguments, and the same
files. Shadow only adds its session entry. This is checked with scripted models
(`apps/orvlet-cli/packages/bootstrap/test/v4-adaptive-routing.test.ts`) and with real local models
(`tests/adaptive-routing-local-models.row1545.test.ts`, opt-in).

## Evaluation before promotion

`scripts/evaluate-adaptive-routing-row1545.mjs` runs a sealed, held-out workload
(`tests/fixtures/adaptive-routing-workload-row1545.json`; its SHA-256 is printed and recorded before
the first run, and the tasks are not used to tune the policy) under the four arms with real local
models served by llama-server (a small and a larger model). Each task runs once per arm in a fresh
workspace and a fresh task; the arm order is rotated per task (a Latin square) so no arm always runs
first. For every run it records: the verification check's result (a script in the workspace, run by
the harness after the turn, never by the model's claim), model steps, steps per model, failed tool
steps and the repair steps after them, adaptive switches, fallback switches, prompt and completion
tokens, and wall time. The report compares arms on pass rate and cost and states the static/shadow
action equivalence per task. Promotion stays a user decision; the script never changes a setting.

## Failure semantics

- The policy never fails a step: an exception in ranking or recording leaves the step on its static
  route and logs the error with ids only.
- A decision for a model that becomes unbuildable while switching falls back to the static route,
  as a stored routing model does today.
- Refusal retry and confidence handoff keep precedence over the policy for the rest of their turn.

## Migration boundary

Additive: the `adaptive` part is optional and absent in every existing routing setting; the new
session entry is ignored by older builds; the snapshot field is additive. No protocol command is
added (the setting travels in the existing `setTaskRouting` payload).
