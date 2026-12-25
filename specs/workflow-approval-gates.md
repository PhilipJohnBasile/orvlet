# Human-only approval gates and stale propagation (row 2097, ThinkRail parity)

`packages/shared/src/gated-workflow.ts` is the pure authority model: a step with `humanGate` publishes its
output as `pending-release`, only `actor: "human"` can release it (`releaseStep`; the agent can neither approve
nor bypass), and a downstream step starts only when every dependency is `released` (`canStart`). Editing an
upstream step marks it and every already-consumed downstream result stale transitively (`markEdited`) and
lists them for explicit retry (`staleStepsNeedingRetry`, `retryStep`); nothing reruns silently. Clean-room: the
authority and invalidation rules are taken, not ThinkRail code.

Orvlet's journaled engine (`specs/dynamic-workflows.md`) has a different state model; mapping this model onto
journal entries and the approval UI is not done, so this row is a model only.

Executed: `tsx --test packages/shared/test/gated-workflow.row2097.test.ts`. Not run: engine integration.

## Wiring (second pass)

- **Engine op.** `world.gate(step, summary)` is a registered, journaled world op (`facade/registry.ts`, `dts.ts`,
  `workflow-world-gate.ts`). It asks through `AgentRuntime.requestHumanRelease`
  (`core/src/runtime/methods/human-release.ts`), which appends the same permission events as any approval and waits
  for the person's answer in the task's approval panel (tool name `WorkflowRelease`, presented by
  `describePermissionRequest`). Only an allow resolves; a denial rejects, so later steps never run. No tool lets an
  agent answer it. Without a human surface the op rejects (fail closed).
- **Graph node.** The visual workflow editor has a Human release step (schema, compile to `world.gate`, validation,
  preview, inspector, add button).
- **Stale results.** A gate is journaled by the hash of its step and summary. When an amended run changes an
  upstream step whose output the summary embeds (the editor's default), the recorded release no longer matches, so
  the person is asked again and the steps after the gate wait for that explicit release instead of reusing the old
  one. A gate whose summary does not embed upstream output is not invalidated by an upstream edit; the editor's
  default summary does embed it.

Executed: `apps/orvlet-cli/packages/bootstrap/test/workflow-human-gate.row2097.test.ts`,
`tests/visual-workflow-gate.row2097.test.ts` and the real Electron run
`tests/fixtures/workflow-human-gate-real-app.row2097.mjs` (CreateWorkflow script with a gate: Allow let the run
continue, Deny stopped it before the step after the gate).
