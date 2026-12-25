// Running-work counts for SessionPane (extracted from
// SessionPane.tsx, row 3494). Pure: only counts the status-panel
// model arrays; no pane state is written.
export interface RunningWorkCountsInput {
  statusPanelModel: {
    runningBashWorks: readonly unknown[];
    runningSubagentWorks: readonly unknown[];
    runningWorkflowRuns: readonly unknown[];
  };
}

export function resolveRunningWorkCounts({ statusPanelModel }: RunningWorkCountsInput) {
  const runningBackgroundWorkCount =
    statusPanelModel.runningBashWorks.length +
    statusPanelModel.runningSubagentWorks.length +
    statusPanelModel.runningWorkflowRuns.length;
  const runningTerminalCount = statusPanelModel.runningBashWorks.length;
  const runningAgentCount = statusPanelModel.runningSubagentWorks.length;
  const runningWorkflowCount = statusPanelModel.runningWorkflowRuns.length;
  return { runningBackgroundWorkCount, runningTerminalCount, runningAgentCount, runningWorkflowCount };
}
