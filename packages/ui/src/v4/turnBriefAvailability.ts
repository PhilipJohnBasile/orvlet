// Turn-brief model label and availability for SessionPane
// (extracted from SessionPane.tsx, row 3494). Pure: only reshapes
// the snapshot config and session capabilities; no pane state is
// written.
export interface TurnBriefAvailabilityInput {
  snapshot: {
    config: { provider?: string; model?: string };
  } | null | undefined;
  readOnly: boolean;
  sessionAi: { capabilities: { tools: { orvletTools: boolean } } };
  turnBriefsEnabled: boolean | undefined;
}

export function resolveTurnBriefAvailability({
  snapshot,
  readOnly,
  sessionAi,
  turnBriefsEnabled,
}: TurnBriefAvailabilityInput) {
  const turnBriefModelLabel = [snapshot?.config.provider, snapshot?.config.model]
    .filter(Boolean)
    .join("/");
  const turnBriefAvailable =
    !readOnly && sessionAi.capabilities.tools.orvletTools && turnBriefsEnabled !== undefined;
  return { turnBriefModelLabel, turnBriefAvailable };
}
