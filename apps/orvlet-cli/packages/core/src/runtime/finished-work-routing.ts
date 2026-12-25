// Runtime side of finished-work model routing (specs/finished-work-routing.md, row 2759). The
// session runtime records every finished turn that ran the repository's tests (route, task kind,
// seconds to passing tests) into the local routing store and consults the store when a new task
// picks its model. A manual pick, an execution-scoped model, subagents and the other explicit
// routing modes always win. Never fails the turn; nothing leaves the machine.
import { chooseRoute, loadRouting, routeKey, type Route } from "../finished-work-routing/index.js";
import { classifyFinishedWorkTaskKind, finishedWorkRoot, routeOfModel } from "./finished-work-recording.js";
import type { AgentRuntimeInternal } from "./internal.js";
import { isRoutableTask, switchLoopModel, buildRoutedModel } from "./task-routing.js";
import type { RegularTurnLoopState } from "./methods/turn-loop-state.js";

/**
 * Opens the turn's finished-work record and, for a new task with measured evidence or a pin, routes
 * the loop to the best route. Runs after the explicit routing modes; any of them (or a manual
 * pick) keeps this from acting.
 */
export async function admitFinishedWorkRoutedTurn(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  now: () => number = Date.now,
): Promise<void> {
  const root = finishedWorkRoot(runtime);
  if (!root) return;
  if (!isRoutableTask(runtime) || state.modelSelectionScope === "execution") return;
  // The task's kind comes from its first turn: a follow-up ("go ahead", "run the tests") keeps it.
  const kind = runtime.finishedWorkTaskKind ?? classifyFinishedWorkTaskKind(state.input);
  runtime.finishedWorkTaskKind = kind;
  const repo = runtime.workspaceRoot;
  runtime.finishedWorkTurn = {
    kind,
    repo,
    route: routeOfModel(state.model),
    startedAt: now(),
    testRuns: 0,
    lastTestPassed: undefined,
    passedAfterSeconds: undefined,
  };
  if (state.manualModelPick === true) return;
  // Later turns of a routed task stay on its route (the session model is not the task's model any more).
  if (runtime.turnNumber !== 0) {
    const held = runtime.finishedWorkDecision;
    if (!held || routeKey(held.route) === routeKey(runtime.finishedWorkTurn.route)) return;
    try {
      const built = await buildRoutedModel(runtime, state, { providerId: held.route.engine, modelId: held.route.model }, "Finished-work route");
      if (!built) return;
      state.routingBaseModel = built;
      await switchLoopModel(runtime, state, built, "finished_work", [`Continuing on ${routeKey(held.route)}, this task's route. ${held.reason}`]);
      runtime.finishedWorkTurn.route = routeOfModel(built);
    } catch (error) {
      runtime.logger?.warn("Finished-work route could not continue; the session model applies", {
        event: "finished_work_routing.continue_failed",
        module: "core.runtime",
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return;
  }
  if (runtime.config.predictiveRouting?.enabled || runtime.config.taskRouting?.autoRouting) return;
  try {
    const data = await loadRouting(root);
    const candidates = (runtime.modelCatalogPort?.listModels() ?? [])
      .filter((entry) => !entry.disabledReason)
      .map((entry): Route => ({ engine: entry.providerId, model: entry.modelId }));
    const choice = chooseRoute({ taskKind: kind, repo, history: data.history, pins: data.pins, candidates });
    if (!choice.route) return;
    if (routeKey(choice.route) === routeKey(runtime.finishedWorkTurn.route)) return;
    const built = await buildRoutedModel(
      runtime,
      state,
      { providerId: choice.route.engine, modelId: choice.route.model },
      "Finished-work route",
    );
    if (!built) return;
    state.routingBaseModel = built;
    await switchLoopModel(runtime, state, built, "finished_work", [choice.reason]);
    runtime.finishedWorkDecision = { route: choice.route, source: choice.source, reason: choice.reason };
    runtime.finishedWorkTurn.route = routeOfModel(built);
  } catch (error) {
    runtime.logger?.warn("Finished-work routing failed; the session model applies", {
      event: "finished_work_routing.failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
