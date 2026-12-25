import type { ModelSelection } from "@orvlet/shared/model-selection";
import type { IModelSelectionService } from "@orvlet/services/model-provider/providerFacadeServices";

/** The boundary-fixed model identity submitted once per Automation Select turn. */
export async function resolveAutomationSubmissionModelSelection(params: {
  selection?: ModelSelection;
  fixedSelection?: ModelSelection;
  readSelection?: () => Promise<ModelSelection | undefined>;
  modelSelectionService: Pick<IModelSelectionService, "getView">;
}): Promise<ModelSelection> {
  // The run has already been fixed and is the fact to execute; re-selection cannot reconnect the account, and it cannot be changed by the current failure.
  if (params.fixedSelection) return params.fixedSelection;
  // The Scheduler may be imported one-way earlier than the Host; the first implementation of the new version is intended to follow the persistence-layer test.
  const selection = params.readSelection ? await params.readSelection() : params.selection;
  if (selection) {
    const view = await params.modelSelectionService.getView({ selection });
    // A model without a thinking option has no reasoning level; the view reports a missing or
    // unsupported level as a selectionIssue when the model needs one.
    if (view.selectionIssue || !view.effectiveSelection) {
      throw new Error("This automation has no usable model. Open it, choose a model and thinking level, and save it.");
    }
    return view.effectiveSelection;
  }

  const preferredSelection = (await params.modelSelectionService.getView()).preferredSelection;
  if (!preferredSelection) {
    throw new Error("This automation has no model, and no default model is set. Choose a model for it or set a default model.");
  }
  return preferredSelection;
}
