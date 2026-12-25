import type { Model, ModelSelection } from "@orvlet/contracts";
import type {
  EffectiveModelSelectionResult,
  ModelRole,
} from "@orvlet/shared/model-selection";
import type { AgentRuntimeInternal } from "../internal.js";
import { createRuntimeModel } from "../methods/runtime-model.js";

/**
 * The role default the host resolved for this session, or undefined when the role is unset or its
 * model was unavailable at session creation (the caller then keeps the session-model behavior).
 */
export function getModelRoleDefault(
  runtime: Pick<AgentRuntimeInternal, "config">,
  role: ModelRole,
): ModelSelection | undefined {
  return runtime.config.modelRoleDefaults?.[role];
}

/**
 * Builds the model for a role default. A role model that can no longer be constructed (removed or
 * disabled after the session started) is logged and reported as undefined so the caller falls back
 * to the session model instead of failing the turn.
 */
export function tryCreateRoleRuntimeModel(
  runtime: AgentRuntimeInternal,
  role: ModelRole,
): { model: Model; selection: ModelSelection } | undefined {
  const selection = getModelRoleDefault(runtime, role);
  if (!selection) return undefined;
  try {
    return { model: createRuntimeModel(runtime, { selection }), selection };
  } catch (error) {
    runtime.logger?.warn("Role default model is unavailable; using the session model", {
      event: "model_role_default.unavailable",
      role,
      providerId: selection.providerId,
      modelId: selection.modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * A role default that the current registry can still run, checked through the host resolver when
 * one is available. Unusable defaults are logged and dropped so the caller keeps its fallback.
 */
export function resolveUsableRoleSelection(
  runtime: Pick<AgentRuntimeInternal, "config" | "logger">,
  role: ModelRole,
  resolveSelection?: (selection: ModelSelection) => EffectiveModelSelectionResult,
): ModelSelection | undefined {
  const selection = getModelRoleDefault(runtime, role);
  if (!selection || !resolveSelection) return selection;
  const result = resolveSelection(selection);
  if (result.effectiveSelection && !result.selectionIssue) return result.effectiveSelection;
  runtime.logger?.warn("Role default model is unavailable; using the session model", {
    event: "model_role_default.unavailable",
    role,
    providerId: selection.providerId,
    modelId: selection.modelId,
    reason: result.selectionIssue ?? "selection-missing",
  });
  return undefined;
}
