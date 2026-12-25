// The RPC side of per-task scratch folders (specs/task-scratch.md, "RPC and the Scratch section"):
// the task output service lists a task's scratch files and promotes one into the workspace.
import type { ITaskOutputService, TaskScratchListing } from "../task-outputs/taskOutputs.js";
import { listTaskScratchFiles, promoteTaskScratchFile, taskScratchDir } from "./taskScratch.js";

/** Adds the scratch methods to the Host's task output service. */
export function withTaskScratch<T extends ITaskOutputService>(
  service: T,
  rootDir: () => string,
): T & Required<Pick<ITaskOutputService, "listTaskScratch" | "promoteTaskScratchFile">> {
  return Object.assign(service, {
    async listTaskScratch(params: { workspaceKey: string; taskId: string }): Promise<TaskScratchListing> {
      const scope = { rootDir: rootDir(), workspaceKey: params.workspaceKey, taskId: params.taskId };
      return { folder: taskScratchDir(scope), files: await listTaskScratchFiles(scope) };
    },
    async promoteTaskScratchFile(params: { workspaceKey: string; taskId: string; workspacePath: string; file: string }) {
      if (typeof params.file !== "string" || !params.file.trim()) throw new Error("Choose a scratch file to promote");
      return promoteTaskScratchFile({
        rootDir: rootDir(),
        workspaceKey: params.workspaceKey,
        taskId: params.taskId,
        workspacePath: params.workspacePath,
        file: params.file,
      });
    },
  });
}
