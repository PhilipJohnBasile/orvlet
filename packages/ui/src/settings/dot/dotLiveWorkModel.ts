import type {
  BackgroundWorkSummary,
  RunningSubagentSummary,
  WorkflowRunState,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildBackgroundTasksModel,
  type BackgroundTaskItem,
} from "@/app-shell/backgroundTasksModel.js";

export interface DotLiveWorkInput {
  backgroundWorks: readonly BackgroundWorkSummary[];
  runningSubagents: readonly RunningSubagentSummary[];
  workflowRuns: readonly WorkflowRunState[];
}

/** Reuse the existing task-work join, scoped to one Bot task's read-only projection. */
export function dotLiveWorkItems(input: DotLiveWorkInput): BackgroundTaskItem[] {
  return buildBackgroundTasksModel({
    ...input,
    retainedCommands: [],
    retainedAgents: [],
    environmentRuns: [],
    pullRequest: null,
  }).running;
}
