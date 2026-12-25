import type {
  ComparisonOrigin,
  CouncilPresetId,
  CouncilProtocol,
  CouncilWorkspaceRef,
  CrossLabRosterPresetId,
} from "@orvlet/shared/model-comparisons";

const NEW_COUNCIL_EVENT = "orvlet:new-council";

export interface CouncilDraft {
  comparisonId?: string;
  preset?: CouncilPresetId;
  protocol?: CouncilProtocol;
  rosterPresetId?: CrossLabRosterPresetId;
  prompt?: string;
  origin?: ComparisonOrigin;
  workspace?: CouncilWorkspaceRef;
}

export function requestNewCouncil(draft: CouncilDraft = {}): void {
  window.dispatchEvent(new CustomEvent(NEW_COUNCIL_EVENT, { detail: draft }));
}

export function requestOpenCouncilSession(comparisonId: string): void {
  requestNewCouncil({ comparisonId });
}

export function onNewCouncilRequested(listener: (draft: CouncilDraft) => void): () => void {
  const handle = (event: Event) => {
    if (event instanceof CustomEvent) listener(event.detail as CouncilDraft);
  };
  window.addEventListener(NEW_COUNCIL_EVENT, handle);
  return () => window.removeEventListener(NEW_COUNCIL_EVENT, handle);
}
