// Dedicated task-options agent for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only resolves
// the agent for the task-options row; no pane state is written.
export interface DedicatedTaskOptionsAgentInput<TExtAgent, TDraftEntry> {
  taskOptionsServerTask: boolean;
  snapshot: { config: { externalAgent?: TExtAgent | null } } | null | undefined;
  taskOptionsDraftEntry: TDraftEntry | undefined;
}

export function resolveDedicatedTaskOptionsAgent<TExtAgent, TDraftEntry extends { id: string; title?: string }>({ taskOptionsServerTask, snapshot, taskOptionsDraftEntry }: DedicatedTaskOptionsAgentInput<TExtAgent, TDraftEntry>) {
  const dedicatedTaskOptionsAgent = !taskOptionsServerTask ? undefined
    : snapshot?.config.externalAgent ?? (taskOptionsDraftEntry ? { id: taskOptionsDraftEntry.id, title: taskOptionsDraftEntry.title } : undefined);
  return { dedicatedTaskOptionsAgent };
}
