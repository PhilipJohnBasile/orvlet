import type { ModelSelectionView } from "@orvlet/services";
import { readComposerRecent, resolveDraftInitialModelSelection } from "@/lib/composerRecent.js";
import type { V4ComposerDraft } from "@/v4/composer/composerDraftStore.js";
import { seedComposerDraftMode } from "@/v4/composer/composerPermissionGrant.js";

/** Shared initialization for common new tasks and first-shared imports; the goal is to make effective choices publicly viewable. */
export function initializeNewTaskDraft(
  draft: V4ComposerDraft,
  workspacePath: string,
  workspaceIdentity: string | undefined,
  view: ModelSelectionView,
): V4ComposerDraft {
  const recent = readComposerRecent(workspacePath, workspaceIdentity);
  return {
    ...draft,
    initializeFromNewTask: undefined,
    // Full access is a per-task choice; a new task never inherits it from the last submission.
    mode: seedComposerDraftMode(recent?.mode),
    planEnabled: false,
    // A draft opened with a chosen model (retry from a checkpoint) keeps it.
    modelSelection:
      draft.modelSelection ??
      recent?.modelSelection ??
      resolveDraftInitialModelSelection(view, null).selection ??
      undefined,
  };
}
