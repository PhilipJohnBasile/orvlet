// Task-options entry projections for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only resolves
// catalog entries; no pane state is written.
export interface TaskOptionsEntriesInput<TAgent> {
  sessionId: string | null;
  draftExternalAgentChoice: { agentId: string } | null | undefined;
  agentCatalog: { result?: { agents: TAgent[] } | null };
  snapshot: { config: { externalAgent?: { id?: string } | null } } | null | undefined;
  sessionAi: { capabilities: { source: string; session: { options?: string } } };
}

export function resolveTaskOptionsEntries<TAgent extends { id: string; openCodeServer?: { configured?: boolean } }>({ sessionId, draftExternalAgentChoice, agentCatalog, snapshot, sessionAi }: TaskOptionsEntriesInput<TAgent>) {
  const taskOptionsDraftEntry = !sessionId && draftExternalAgentChoice
    ? agentCatalog.result?.agents.find((agent) => agent.id === draftExternalAgentChoice.agentId)
    : undefined;
  const taskOptionsBoundAgentId = sessionId ? snapshot?.config.externalAgent?.id : undefined;
  const taskOptionsBoundEntry = taskOptionsBoundAgentId
    ? agentCatalog.result?.agents.find((agent) => agent.id === taskOptionsBoundAgentId)
    : undefined;
  const taskOptionsServerTask = sessionAi.capabilities.source === "reported"
    ? sessionAi.capabilities.session.options === "advertised"
    : (snapshot?.config.externalAgent ? taskOptionsBoundEntry : taskOptionsDraftEntry)?.openCodeServer?.configured === true;
  return { taskOptionsDraftEntry, taskOptionsBoundAgentId, taskOptionsBoundEntry, taskOptionsServerTask };
}
