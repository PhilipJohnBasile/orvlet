import type { OrvletProvider, OrvletTaskRuntimeStatus } from "@orvlet/shared";

function isBusyTaskRuntimeStatus(status: OrvletTaskRuntimeStatus): boolean {
  return status === "creating" || status === "restoring" || status === "streaming";
}

function buildTaskProviderByTaskId(
  optimisticTaskMetaByTaskId: Record<string, { provider?: OrvletProvider }>,
  taskListCache?: Array<{ taskId: string; provider?: OrvletProvider }> | null,
): Record<string, OrvletProvider | undefined> {
  const providerByTaskId: Record<string, OrvletProvider | undefined> = {};

  for (const task of taskListCache ?? []) {
    if (!task.provider) {
      continue;
    }
    providerByTaskId[task.taskId] = task.provider;
  }

  for (const [taskId, meta] of Object.entries(optimisticTaskMetaByTaskId)) {
    if (!meta.provider) {
      continue;
    }
    providerByTaskId[taskId] = meta.provider;
  }

  return providerByTaskId;
}

export function hasBusyTaskInWorkspaceProvider(
  selectedProvider: OrvletProvider,
  taskRuntimeByTaskId: Record<string, { status: OrvletTaskRuntimeStatus; provider?: OrvletProvider }>,
  optimisticTaskMetaByTaskId: Record<string, { provider?: OrvletProvider }>,
  taskListCache?: Array<{ taskId: string; provider?: OrvletProvider }> | null,
  activeTaskId?: string | null,
): boolean {
  const providerByTaskId = buildTaskProviderByTaskId(optimisticTaskMetaByTaskId, taskListCache);
  const normalizedActiveTaskId = activeTaskId?.trim() ?? "";

  for (const [taskId, runtimeState] of Object.entries(taskRuntimeByTaskId)) {
    if (!isBusyTaskRuntimeStatus(runtimeState.status)) {
      continue;
    }

    // The runtime map also includes non-optimistic tasks; the provider defect cannot be directly attributed to a fixed provider,
    // Otherwise, unrelated tasks may be mistakenly considered busy and the reload/sync menu stays disabled for a long time.
    // The busy lock protects the provider process within the workspace; prefer the runtime closest to the current mode of operation
    // provider, returning taskList/cache again; not for judgment, but to lock the bottom of the current activeTask.
    const taskProvider = runtimeState.provider ?? providerByTaskId[taskId];
    if (!taskProvider) {
      // At the stage when the first message was sent / runtime changed, the task provider may not yet have synchronized taskList.
      // I think that "not busy" will finish loading, and during that time the provider can change the model.
      // Use the busy condition of the current activeTask as a bottom lock to prevent loading the wrong provider.
      if (normalizedActiveTaskId.length > 0 && normalizedActiveTaskId === taskId) {
        return true;
      }
      continue;
    }

    if (taskProvider === selectedProvider) {
      return true;
    }
  }

  return false;
}
