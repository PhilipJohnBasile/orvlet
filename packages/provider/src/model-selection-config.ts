import {
  MODEL_ROLES,
  type ModelRole,
  type ModelRoleDefaults,
} from "@orvlet/shared/model-selection";
import {
  validateModelSelectionOptions,
  type ModelSelection,
  type ProviderRegistryView,
} from "./registry.js";

export type InitialModelSelectionResolution =
  | {
      readonly source: "configured-default" | "registry-fallback";
      readonly selection: ModelSelection;
    }
  | { readonly source: "none" };

interface ModelSelectionCompletionView {
  readonly providers: readonly {
    readonly providerId: string;
    readonly models: readonly {
      readonly modelId: string;
      readonly config: {
        readonly optionSpecs: {
          readonly reasoningLevel: { readonly values: readonly string[] };
        };
      };
    }[];
  }[];
}

export function resolveInitialModelSelection(input: {
  readonly configuredDefault?: ModelSelection;
  readonly registry: ProviderRegistryView;
}): InitialModelSelectionResolution {
  // Only built here Host The initial recommendation, not to analyze the intention of the session. default failure is the preference that can be abandoned,
  // must continue to Registry Order recommendation; the rules of history choice cannot be misused to initiate the new draft.
  if (input.configuredDefault) {
    if (isSelectable(input.registry, input.configuredDefault)) {
      return {
        source: "configured-default",
        selection: freezeSelection(input.configuredDefault),
      };
    }
    // The stored default still names an available model, but its reasoning level is missing or no
    // longer offered (for example after Fetch models refreshed the model's levels). The model is the
    // user's choice, so it stays the default with its highest level instead of the first model of
    // the registry (specs/provider-neutral-models.md).
    const provider = input.registry.providers.find(
      (candidate) => candidate.providerId === input.configuredDefault!.providerId,
    );
    if (provider && provider.config.visibility !== "hidden") {
      const completed = completeNewModelSelection(input.registry, {
        providerId: input.configuredDefault.providerId,
        modelId: input.configuredDefault.modelId,
      });
      if (completed) return { source: "configured-default", selection: freezeSelection(completed) };
    }
  }

  // Only for a new draft Host Initial recommendation; history unlinked state cannot enter this initialized branch.
  for (const provider of input.registry.providers) {
    if (provider.config.visibility === "hidden") continue;
    for (const model of provider.models) {
      const selection = completeNewModelSelection(input.registry, {
        providerId: provider.providerId,
        modelId: model.modelId,
      });
      if (selection) return { source: "registry-fallback", selection: freezeSelection(selection) };
    }
  }
  return { source: "none" };
}

/** Building the highest level only when the user initially chooses a model or a new startup; cannot be used to restore/The analysis has a choice. */
export function completeNewModelSelection(
  registry: ModelSelectionCompletionView,
  selection: ModelSelection,
): ModelSelection | undefined {
  const model = registry.providers
    .find((provider) => provider.providerId === selection.providerId)
    ?.models.find((candidate) => candidate.modelId === selection.modelId);
  const reasoningLevel = model?.config.optionSpecs.reasoningLevel.values.at(-1);
  if (!reasoningLevel) return undefined;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    options: { reasoningLevel },
  };
}

/**
 * A standard to be submitted Selection.
 * Only retain the model identity when there is an option missing or failing, waiting for the user to choose the archive; the active choice of the model goes differently completion.
 * Any implementation entrance must be confirmed again after that Selection Complete, cannot be silent.
 */
export function normalizeModelSelection(
  registry: ModelSelectionCompletionView,
  selection: ModelSelection,
): ModelSelection | undefined {
  const model = registry.providers
    .find((provider) => provider.providerId === selection.providerId)
    ?.models.find((candidate) => candidate.modelId === selection.modelId);
  if (!model) return undefined;
  const values = model.config.optionSpecs.reasoningLevel.values;
  const reasoningLevel = selection.options?.reasoningLevel;
  if (reasoningLevel !== undefined && values.includes(reasoningLevel)) return selection;
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
  };
}

function isSelectable(registry: ProviderRegistryView, selection: ModelSelection): boolean {
  const provider = registry.providers.find(
    (candidate) => candidate.providerId === selection.providerId,
  );
  if (provider?.config.visibility === "hidden") return false;
  const model = provider?.models.find((candidate) => candidate.modelId === selection.modelId);
  if (!model) return false;
  return validateModelSelectionOptions(model, selection).ok;
}

function freezeSelection(selection: ModelSelection): ModelSelection {
  return Object.freeze({
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: Object.freeze({ ...selection.options }) } : {}),
  });
}

export type ModelRoleResolution =
  | { readonly status: "unset" }
  | { readonly status: "available"; readonly selection: ModelSelection }
  | { readonly status: "missing"; readonly requested: ModelSelection };

/**
 * Resolve a stored role default against the current registry. A model that is gone, disabled or
 * hidden is reported as missing so callers keep the session-model behavior; a reasoning level
 * the model no longer offers is replaced by its highest level, as for a new selection.
 */
export function resolveModelRoleSelection(
  registry: ProviderRegistryView,
  requested: ModelSelection | undefined,
): ModelRoleResolution {
  if (!requested) return { status: "unset" };
  if (isSelectable(registry, requested)) {
    return { status: "available", selection: freezeSelection(requested) };
  }
  const provider = registry.providers.find(
    (candidate) => candidate.providerId === requested.providerId,
  );
  if (provider && provider.config.visibility !== "hidden") {
    const completed = completeNewModelSelection(registry, {
      providerId: requested.providerId,
      modelId: requested.modelId,
    });
    if (completed && isSelectable(registry, completed)) {
      return { status: "available", selection: freezeSelection(completed) };
    }
  }
  return { status: "missing", requested: freezeSelection(requested) };
}

export interface ModelRoleDefaultView {
  readonly role: ModelRole;
  readonly status: ModelRoleResolution["status"];
  /** The effective selection when available; the stored selection when missing. */
  readonly selection?: ModelSelection;
}

export interface ModelRoleDefaultsView {
  readonly roles: readonly ModelRoleDefaultView[];
}

/** Settings projection: every role in a fixed order, with its stored model's current availability. */
export function projectModelRoleDefaults(
  registry: ProviderRegistryView,
  defaults: ModelRoleDefaults | undefined,
): ModelRoleDefaultsView {
  return Object.freeze({
    roles: Object.freeze(
      MODEL_ROLES.map((role): ModelRoleDefaultView => {
        const resolution = resolveModelRoleSelection(registry, defaults?.[role]);
        switch (resolution.status) {
          case "unset":
            return Object.freeze({ role, status: "unset" as const });
          case "available":
            return Object.freeze({
              role,
              status: "available" as const,
              selection: resolution.selection,
            });
          case "missing":
            return Object.freeze({
              role,
              status: "missing" as const,
              selection: resolution.requested,
            });
        }
      }),
    ),
  });
}
