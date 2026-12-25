// Draft external-agent chosen flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only checks choice
// presence; no pane state is written.
export interface DraftExternalAgentChosenInput {
  draftExternalAgentChoice: unknown;
}

export function resolveDraftExternalAgentChosen({ draftExternalAgentChoice }: DraftExternalAgentChosenInput) {
  const draftExternalAgentChosen = Boolean(draftExternalAgentChoice);
  return { draftExternalAgentChosen };
}
