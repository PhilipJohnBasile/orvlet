import { mcpBridgeError, type McpBridgeError, type OrvletTaskMeta } from "@orvlet/shared";

export type TaskLinkOpenOutcome =
  | { ok: true; result: { opened: true } }
  | { ok: false; error: McpBridgeError };
export interface TaskLinkTarget {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/** Read from the current owner, then navigate only while that exact admission remains current. */
export async function openVerifiedTaskLink(
  target: TaskLinkTarget,
  ports: {
    read(target: TaskLinkTarget): Promise<OrvletTaskMeta | null>;
    isCurrent(): boolean;
    open(target: TaskLinkTarget): void;
  },
): Promise<TaskLinkOpenOutcome> {
  const unavailable = (): TaskLinkOpenOutcome => ({
    ok: false,
    error: mcpBridgeError(
      "unavailable",
      "This task's workspace connection changed or is unavailable. Open or connect it and try again.",
    ),
  });
  if (!ports.isCurrent()) return unavailable();
  try {
    const task = await ports.read(target);
    if (!ports.isCurrent()) return unavailable();
    if (
      !task ||
      task.taskId !== target.taskId ||
      (task.workspaceIdentity?.trim() || task.workspacePath) !==
        (target.workspaceIdentity?.trim() || target.workspacePath)
    ) {
      return {
        ok: false,
        error: mcpBridgeError("not_found", "This task no longer exists in the linked workspace."),
      };
    }
    ports.open(target);
    return { ok: true, result: { opened: true } };
  } catch {
    return unavailable();
  }
}
