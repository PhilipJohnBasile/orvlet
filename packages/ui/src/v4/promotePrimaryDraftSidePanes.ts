import {
  announceDraftSessionPromoted,
  type DraftSessionPromotion,
} from "@/lib/draftSessionPromotion.js";
import { V4_PRIMARY_PANE_ID } from "@/v4/paneLayoutTree.js";
import { useDraftAgentProfileStore } from "@/store/draftAgentProfileStore.js";
import { useDraftPermissionProfileStore } from "@/store/draftPermissionProfileStore.js";
import { useDraftExternalAgentStore } from "@/store/draftExternalAgentStore.js";

/** Only acceptance of the primary draft consumes workspace-owned pending choices. */
export function resetPrimaryDraftWorkspaceChoices(paneId: string, workspaceKey: string): void {
  if (paneId !== V4_PRIMARY_PANE_ID) return;
  useDraftAgentProfileStore.getState().reset(workspaceKey);
  useDraftPermissionProfileStore.getState().reset(workspaceKey);
  useDraftExternalAgentStore.getState().choose(workspaceKey, null);
}

/** Workspace null-owner tools belong to the primary draft, not a secondary pane's draft. */
export function promotePrimaryDraftSidePanes(
  paneId: string,
  promotion: DraftSessionPromotion,
): void {
  if (paneId !== V4_PRIMARY_PANE_ID) return;
  announceDraftSessionPromoted(promotion);
}
