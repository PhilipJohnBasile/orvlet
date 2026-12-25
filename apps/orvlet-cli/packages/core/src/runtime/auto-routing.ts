// Runtime side of automatic model routing by task difficulty (specs/auto-model-routing-row2565.md,
// row 2565). When the task's routing setting carries `autoRouting`, each ordinary user turn is
// classified from its own text and the loop model switches to the configured model the tier picks.
// The decision travels with the turn's model requests so the Request inspector can say which model
// answered and why. Never fails the turn: any problem keeps the session's model.
import type { Model } from "@orvlet/contracts";
import {
  classifyAutoRoutingDifficulty,
  describeAutoRoutingDecision,
  modelParameterCount,
  routeAutoModel,
  sameAutoRoutedModel,
  type AutoRoutingDecision,
} from "@orvlet/shared/auto-routing";
import type { AgentRuntimeInternal } from "./internal.js";
import { isRoutableTask, switchLoopModel } from "./task-routing.js";
import { createTurnModel } from "./methods/turn-model.js";
import type { RegularTurnLoopState } from "./methods/turn-loop-state.js";

export interface AutoRoutingDeps {
  buildModel?: (
    runtime: AgentRuntimeInternal,
    state: RegularTurnLoopState,
    model: { providerId: string; modelId: string },
  ) => Promise<Model | undefined>;
  switchModel?: (
    runtime: AgentRuntimeInternal,
    state: RegularTurnLoopState,
    next: Model,
    explanation?: string[],
  ) => Promise<void>;
}

/**
 * Routes this turn's step when the user turned automatic routing on. A manual model pick wins the
 * turn, as does an execution-scoped model; subagent and child sessions never route.
 */
export async function admitAutoRoutedTurn(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  deps: AutoRoutingDeps = {},
): Promise<void> {
  const setting = runtime.config.taskRouting?.autoRouting;
  if (!setting) return;
  if (!isRoutableTask(runtime) || state.modelSelectionScope === "execution") return;
  if (state.manualModelPick === true) return;
  try {
    const candidates = (runtime.modelCatalogPort?.listModels() ?? [])
      .filter((entry) => !entry.disabledReason)
      .map((entry) => ({
        providerId: entry.providerId,
        modelId: entry.modelId,
        parametersB: modelParameterCount(entry.modelId),
        ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
        ...(entry.reasoningLevels.length > 0 ? { reasoningLevels: entry.reasoningLevels } : {}),
      }));
    const classified = classifyAutoRoutingDifficulty({
      prompt: state.input,
      ...(runtime.getPlanEnabled() ? { planMode: true } : {}),
      ...(state.inputAttachmentCounts ? { attachmentCount: state.inputAttachmentCounts.total } : {}),
    });
    const decision = routeAutoModel({
      candidates,
      tier: setting.tier,
      difficulty: classified.difficulty,
      signals: classified.signals,
      current: { providerId: String(state.model.providerId), modelId: String(state.model.modelId) },
    });
    if ("problem" in decision) {
      runtime.logger?.info("Automatic routing kept the session model", {
        event: "auto_routing.skipped",
        module: "core.runtime",
        reason: decision.problem,
      });
      return;
    }
    runtime.autoRoutingDecision = decision;
    // The selection is reported even when the model does not change: the reason belongs to this
    // request, and the effort tier may still raise its reasoning level.
    if (sameAutoRoutedModel(decision, {
      providerId: String(state.model.providerId),
      modelId: String(state.model.modelId),
      ...(state.model.options.reasoningLevel !== undefined ? { reasoningLevel: state.model.options.reasoningLevel } : {}),
    })) {
      runtime.logger?.info("Automatic routing kept the same model", {
        event: "auto_routing.same_model",
        module: "core.runtime",
        tier: decision.tier,
        difficulty: decision.difficulty,
      });
      return;
    }
    // The effort tier's reasoning level is part of the selection, so the request carries it like a
    // level the user picked (specs/auto-model-routing-row2565.md).
    const build = deps.buildModel ?? ((rt, _st, model) => {
      try {
        return Promise.resolve(createTurnModel(rt, {
          selection: {
            ...model,
            ...(decision.reasoningLevel ? { options: { reasoningLevel: decision.reasoningLevel } } : {}),
          },
        }));
      } catch {
        return Promise.resolve(undefined);
      }
    });
    const built = await build(runtime, state, decision.model);
    if (!built) return;
    state.routingBaseModel = built;
    const applySwitch =
      deps.switchModel ?? ((rt, st, next, lines) => switchLoopModel(rt, st, next, "difficulty", lines));
    await applySwitch(runtime, state, built, [describeAutoRoutingDecision(decision)]);
    runtime.logger?.info("Automatic routing decision", {
      event: "auto_routing.decision",
      module: "core.runtime",
      tier: decision.tier,
      difficulty: decision.difficulty,
      chosenProviderId: decision.model.providerId,
      chosenModelId: decision.model.modelId,
    });
  } catch (error) {
    runtime.logger?.warn("Automatic routing failed; the session model applies", {
      event: "auto_routing.failed",
      module: "core.runtime",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The decision of this task's latest routed turn, for a receipt or a test. */
export function autoRoutingDecisionOf(runtime: Pick<AgentRuntimeInternal, "autoRoutingDecision">): AutoRoutingDecision | undefined {
  return runtime.autoRoutingDecision;
}
