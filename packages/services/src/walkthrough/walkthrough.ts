// Evidence-based task walkthroughs (specs/task-walkthrough.md), built by the Host that owns the
// workspace from the task's recorded tool events. No model, no state.
import { ServiceChannels, type TaskWalkthrough, type TaskWalkthroughScope } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface TaskWalkthroughRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  scope: TaskWalkthroughScope;
}

export interface IWalkthroughService {
  getWalkthrough(request: TaskWalkthroughRequest): Promise<TaskWalkthrough>;
}

export const IWalkthroughService = createServiceDescriptor<IWalkthroughService>(ServiceChannels.Walkthroughs);
