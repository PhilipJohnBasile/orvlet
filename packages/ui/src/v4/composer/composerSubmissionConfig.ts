import { resolveExecutionState, type ModelSelection } from "@orvlet/shared";
import { submissionModeSchema, type SubmissionMode } from "@orvlet/shared/orvlet-protocol-v4";
import type { ModelSelectionView } from "@orvlet/services";
import { validateModelSelectionOptions } from "@orvlet/provider";

export interface ComposerSubmissionConfig {
  modelSelection?: ModelSelection;
  mode: SubmissionMode;
  planEnabled: boolean;
  /** This message uses the model card instead of its saved task preset (row 2927). */
  useModelCardDefaults?: boolean;
}

/** At submission time, freeze this Submission's execution configuration according to the Composer intent. */
export function createComposerSubmissionConfig(
  composer:
    | { mode?: string; planEnabled?: boolean; modelSelection?: ModelSelection }
    | null
    | undefined,
  view: ModelSelectionView | null,
  externalAgent = false,
): ComposerSubmissionConfig | null {
  // read-only subsession and Composer of an unmounted SessionPane have no draft; such scenarios cannot have a submission configuration,
  // Not read because of rendering; an undefined submission prohibition would let the entire session collapse.
  if (!composer) {
    return null;
  }
  if (externalAgent) {
    const mode = submissionModeSchema.safeParse(composer.mode);
    if (!mode.success) return null;
    return Object.freeze({ mode: mode.data === "plan" ? "build" : mode.data, planEnabled: resolveExecutionState(composer).planEnabled });
  }
  const selection = composer.modelSelection;
  const mode = submissionModeSchema.safeParse(composer.mode);
  const model =
    selection &&
    view?.providers
      .find((provider) => provider.providerId === selection.providerId)
      ?.models.find((candidate) => candidate.modelId === selection.modelId);
  if (!mode.success || !selection || !model || !validateModelSelectionOptions(model, selection).ok)
    return null;
  // Do not read Session or display another name; copy all selected leaves and avoid awaiting, since the user may change this request.
  return Object.freeze({
    mode: mode.data === "plan" ? "build" : mode.data,
    planEnabled: resolveExecutionState(composer).planEnabled,
    modelSelection: Object.freeze({
      providerId: selection.providerId,
      modelId: selection.modelId,
      options: Object.freeze({ reasoningLevel: selection.options!.reasoningLevel! }),
    }),
  });
}
