import { stat } from "node:fs/promises";
import type { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import {
  taskWindowLookupRequestSchema,
  type TaskWindowLookupResult,
} from "@orvlet/shared/task-window-restore";

export interface LoadedTaskWindowSource {
  token: object;
  taskService: Pick<IOrvletTaskService, "getTaskMeta">;
}

/** This validates only an already loaded local source; it cannot open or reconnect one. */
export async function lookupTaskWindow(
  raw: unknown,
  loadedSource: (workspacePath: string) => LoadedTaskWindowSource | null,
  isDirectory: (path: string) => Promise<boolean> = async (path) =>
    (await stat(path)).isDirectory(),
): Promise<TaskWindowLookupResult | null> {
  const parsed = taskWindowLookupRequestSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { requestId, target } = parsed.data;
  const unavailable: TaskWindowLookupResult = {
    type: "task-window-lookup-result",
    requestId,
    status: "unavailable",
  };
  const workspaceIdentity = target.workspaceIdentity?.trim();
  if (target.remoteSessionId || (workspaceIdentity && workspaceIdentity !== target.workspacePath))
    return unavailable;
  const admitted = loadedSource(target.workspacePath);
  if (!admitted) return unavailable;
  const current = () => {
    const next = loadedSource(target.workspacePath);
    return next?.token === admitted.token && next.taskService === admitted.taskService;
  };
  try {
    if (!(await isDirectory(target.workspacePath)) || !current()) return unavailable;
    const meta = await admitted.taskService.getTaskMeta(target);
    if (!current()) return unavailable;
    if (!meta) return { ...unavailable, status: "missing" };
    if (
      meta.taskId !== target.taskId ||
      meta.workspacePath !== target.workspacePath ||
      (meta.workspaceIdentity?.trim() || meta.workspacePath) !== target.workspacePath
    )
      return unavailable;
    return {
      ...unavailable,
      status: "available",
      ...(meta.title ? { title: meta.title.slice(0, 200) } : {}),
    };
  } catch {
    return unavailable;
  }
}
