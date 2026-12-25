import { parseModelPickerValue, type ModelSelection } from "@orvlet/shared/model-selection";
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import { listAppEffortOptions } from "../effort-options.js";
import { parseInlineModelArgs } from "../model-inline.js";
import { rememberCurrentModelSelection } from "../model-selection.js";
import { readRecentModels, recentModelsReply, recordRecentModel } from "../recent-models.js";
import type { CommandCenterDeps, CommandCenterModelOption } from "../types.js";

export async function handleModelCommand(
  args: string,
  deps: CommandCenterDeps,
  selectedRef?: ModelSelection,
): Promise<TuiSubmitPromptResult> {
  const app = await deps.getApp();
  const current = app.getModel?.();
  const options = app.listModels ? await app.listModels() : undefined;

  if (!app.getModel || !app.listModels || !app.setModel || !options) {
    return {
      mode: deps.getMode?.(),
      response: "Model selection is not available in this client.",
      exitCode: 1,
    };
  }

  if (!selectedRef && (args.length === 0 || args === "list")) {
    const effortOptions = await listAppEffortOptions(app);
    return {
      ...(effortOptions ? { effortOptions } : {}),
      mode: deps.getMode?.(),
      model: current,
      modelOptions: options,
      response: formatModelList(current, options),
      thoughtLevel: app.getThoughtLevel?.(),
    };
  }

  if (!selectedRef && args.trim().toLowerCase() === "recent") {
    return {
      mode: deps.getMode?.(),
      model: current,
      ...recentModelsReply(await readRecentModels(deps), options, current),
    };
  }

  try {
    // `/model <name> [effort] [speed]`: a word that is not a catalog id is resolved inline and every
    // word is checked before the model changes (row 1761, specs/tui-v537-cli-refresh.md).
    const exactCatalogId = options.some((option) => `${option.ref.providerId}/${option.ref.modelId}` === args);
    let selection: ModelSelection;
    let speedWord: string | undefined;
    let speedWarning = "";
    let speedTier: Parameters<NonNullable<NonNullable<typeof app.runtime>["setTaskServiceTier"]>>[0] | undefined;
    if (selectedRef || exactCatalogId) {
      selection = resolveTuiModelSelection(args, options, selectedRef);
    } else {
      const inline = parseInlineModelArgs(args, options);
      if (!inline.ok) {
        return {
          mode: deps.getMode?.(),
          response: inline.message,
          exitCode: 1,
          model: current,
          modelOptions: options,
          thoughtLevel: app.getThoughtLevel?.(),
        };
      }
      selection = inline.selection;
      if (inline.speed) {
        if (!app.runtime?.setTaskServiceTier) throw new Error("Speed selection is not available in this client.");
        speedTier = inline.speed.tier;
        speedWord = inline.speed.word;
      }
    }
    const result = await app.setModel(selection);
    if (speedTier) {
      const applied = await app.runtime!.setTaskServiceTier!(speedTier);
      if (applied.status === "unavailable") {
        speedWord = undefined;
        speedWarning = "\nWarning: The speed could not be saved for this task and was not changed.";
      }
    }
    const persistenceWarning = await rememberCurrentModelSelection(app, deps);
    await recordRecentModel(deps, `${selection.providerId}/${selection.modelId}`);
    const effortOptions = await listAppEffortOptions(app);
    return {
      ...(effortOptions ? { effortOptions } : {}),
      mode: deps.getMode?.(),
      model: result.model,
      modelOptions: options,
      modelSetupRequired: false,
      response: `Model switched to ${result.model} (${selection.options!.reasoningLevel}${speedWord ? `, speed ${speedWord}` : ""}).${speedWarning}${persistenceWarning}`,
      thoughtLevel: result.thoughtLevel ?? app.getThoughtLevel?.(),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      mode: deps.getMode?.(),
      response: `Unable to switch model: ${message}`,
      exitCode: 1,
      model: current,
      modelOptions: options,
      thoughtLevel: app.getThoughtLevel?.(),
    };
  }
}

/** A deliberate new selection uses the catalog default; restored selections never pass here. */
function resolveTuiModelSelection(
  args: string,
  options: readonly CommandCenterModelOption[],
  selectedRef?: ModelSelection,
): ModelSelection {
  // Exact catalog matching preserves literal slashes and dollar signs in model IDs.
  const requested =
    selectedRef ??
    options.find((option) => `${option.ref.providerId}/${option.ref.modelId}` === args)?.ref ??
    parseModelPickerValue(args);
  const option = options.find(
    ({ ref }) => ref.providerId === requested.providerId && ref.modelId === requested.modelId,
  );
  if (!option) throw new Error(`Model is not available: ${args}`);
  if (option.disabledReason) throw new Error(option.disabledReason);
  const reasoningLevel = requested.options?.reasoningLevel ?? option.reasoning?.defaultLevel;
  if (
    !reasoningLevel ||
    !option.reasoning?.levels.some((level) => level.value === reasoningLevel)
  ) {
    throw new Error(
      `Select a supported reasoning effort: ${option.reasoning?.levels.map((level) => level.value).join(", ") || "none available"}`,
    );
  }
  return {
    providerId: requested.providerId,
    modelId: requested.modelId,
    options: { reasoningLevel },
  };
}

function formatModelList(current: string | undefined, options: CommandCenterModelOption[]): string {
  const currentLine = `Current model: ${current || "not selected"}.`;
  if (options.length === 0) {
    return `${currentLine}\nNo selectable models are configured.`;
  }

  const lines = options.map((option) => {
    const id = `${option.ref.providerId}/${option.ref.modelId}`;
    const provider = option.providerLabel ?? option.ref.providerId;
    const disabled = option.disabledReason ? ` — ${option.disabledReason}` : "";
    return `- ${id} (${option.label}; ${provider})${disabled}`;
  });

  return [
    currentLine,
    "Available models:",
    ...lines,
    "Use /model <provider/model> to select a model, then /effort <level> to change reasoning effort.",
  ].join("\n");
}
