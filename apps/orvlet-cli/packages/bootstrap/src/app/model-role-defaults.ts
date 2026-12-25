// Role default models (Settings → Default models): resolved once per session against the current
// registry. Roles whose model is gone are dropped with a log entry so the session keeps the
// session-model behavior for them; nothing here fails session creation.

import type { Logger, ModelSelection } from "@orvlet/contracts";
import type { AgentRuntimeConfig } from "@orvlet/core";
import { resolveModelRoleSelection } from "@orvlet/provider";
import type { BuiltInSubagentModelSelectionOverrides } from "@orvlet/shared";
import {
  MODEL_ROLES,
  type EffectiveModelSelectionResult,
  type ModelRoleDefaults,
} from "@orvlet/shared/model-selection";
import type { ProviderRegistryModelSource } from "./provider-registry-model-runtime.js";

/**
 * Complete built-in specialist overrides whose model offers exactly one reasoning level
 * (for example `["default"]`) and whose stored entry omitted `options.reasoningLevel`.
 * Multi-level models without a chosen level keep their raw selection so execution fails closed.
 */
export function resolveBuiltInSubagentModelSelectionOverrides(
  baseOverrides: BuiltInSubagentModelSelectionOverrides | undefined,
  runtimeOverrides: BuiltInSubagentModelSelectionOverrides | undefined,
  registry: ProviderRegistryModelSource | undefined,
): BuiltInSubagentModelSelectionOverrides {
  const merged = { ...baseOverrides, ...runtimeOverrides };
  if (!registry) return merged;
  const resolved: BuiltInSubagentModelSelectionOverrides = {};
  for (const [name, selection] of Object.entries(merged) as Array<
    [keyof BuiltInSubagentModelSelectionOverrides, ModelSelection | undefined]
  >) {
    if (!selection) continue;
    if (selection.options?.reasoningLevel !== undefined) {
      resolved[name] = selection;
      continue;
    }
    const levels = registry.getModel(selection.providerId, selection.modelId)?.config.optionSpecs
      .reasoningLevel.values;
    resolved[name] =
      levels?.length === 1
        ? {
            ...selection,
            options: { ...selection.options, reasoningLevel: levels[0]! },
          }
        : selection;
  }
  return resolved;
}

export function resolveSessionModelRoleDefaults(input: {
  readonly requested: ModelRoleDefaults | undefined;
  readonly registry: ProviderRegistryModelSource | undefined;
  readonly logger?: Pick<Logger, "info" | "warn">;
}): ModelRoleDefaults | undefined {
  if (!input.requested || !input.registry) return undefined;
  const view = input.registry.getView();
  const resolved: Partial<Record<(typeof MODEL_ROLES)[number], ModelSelection>> = {};
  for (const role of MODEL_ROLES) {
    const resolution = resolveModelRoleSelection(view, input.requested[role]);
    if (resolution.status === "available") {
      resolved[role] = resolution.selection;
    } else if (resolution.status === "missing") {
      input.logger?.warn("Role default model is missing; the session model is used", {
        event: "model_role_default.missing",
        role,
        providerId: resolution.requested.providerId,
        modelId: resolution.requested.modelId,
      });
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

/** Workflow-actor role default, re-checked when the actor starts because the registry may have changed. */
export function resolveWorkflowActorRoleSelection(
  runtimeConfig: Pick<AgentRuntimeConfig, "modelRoleDefaults">,
  options: {
    readonly resolveEffectiveModelSelection?: (
      selection: ModelSelection,
    ) => EffectiveModelSelectionResult;
  },
  logger?: Pick<Logger, "warn">,
): { roleSelection?: ModelSelection } {
  const selection = runtimeConfig.modelRoleDefaults?.workflowActor;
  if (!selection) return {};
  if (!options.resolveEffectiveModelSelection) return { roleSelection: selection };
  const result = options.resolveEffectiveModelSelection(selection);
  if (result.effectiveSelection && !result.selectionIssue) {
    return { roleSelection: result.effectiveSelection };
  }
  logger?.warn("Workflow actor role model is unavailable; the parent session model is used", {
    event: "model_role_default.unavailable",
    role: "workflowActor",
    providerId: selection.providerId,
    modelId: selection.modelId,
    reason: result.selectionIssue ?? "selection-missing",
  });
  return {};
}
