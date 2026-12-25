import { randomUUID } from "node:crypto";
import type { UtilityProcess } from "electron";
import {
  HostMessageTypes,
  taskWindowLookupResultSchema,
  type TaskWindowLookupRequest,
  type TaskWindowLookupResult,
  type UntrustedOpenTaskWindowRequest,
} from "@orvlet/shared";

/** One read-only lookup tied to the exact live Host, not a serialized PID or renderer answer. */
export function requestTaskWindowLookup(
  host: Pick<UtilityProcess, "on" | "removeListener" | "postMessage">,
  target: TaskWindowLookupRequest["target"],
  timeoutMs = 5_000,
): Promise<TaskWindowLookupResult> {
  return new Promise((resolve) => {
    const requestId = randomUUID();
    let done = false;
    const finish = (result: TaskWindowLookupResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      host.removeListener("message", receive);
      host.removeListener("exit", unavailable);
      resolve(result);
    };
    const unavailable = () =>
      finish({ type: "task-window-lookup-result", requestId, status: "unavailable" });
    const receive = (raw: unknown) => {
      const parsed = taskWindowLookupResultSchema.safeParse(raw);
      if (parsed.success && parsed.data.requestId === requestId) finish(parsed.data);
    };
    const timer = setTimeout(unavailable, timeoutMs);
    host.on("message", receive);
    host.on("exit", unavailable);
    try {
      host.postMessage({
        type: HostMessageTypes.TaskWindowLookup,
        requestId,
        target: {
          taskId: target.taskId,
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
        },
      });
    } catch {
      unavailable();
    }
  });
}

/** Main's manual-open admission, kept beside the Host lookup used to prove task ownership. */
export function isRemoteTaskWindowRequest(request: UntrustedOpenTaskWindowRequest): boolean {
  const identity = request.workspaceIdentity?.trim();
  return Boolean(request.remoteSessionId || (identity && identity !== request.workspacePath));
}

export async function admitLocalTaskWindowRequest(
  request: UntrustedOpenTaskWindowRequest,
  deps: {
    workspacePaths(): ReadonlySet<string>;
    lookupLocalTask(): Promise<TaskWindowLookupResult>;
    ownerStillCurrent(): boolean;
  },
): Promise<boolean> {
  if (isRemoteTaskWindowRequest(request)) return false;
  if (!deps.ownerStillCurrent() || !deps.workspacePaths().has(request.workspacePath)) return false;
  const result = await deps.lookupLocalTask();
  return (
    result.status === "available" &&
    deps.ownerStillCurrent() &&
    deps.workspacePaths().has(request.workspacePath)
  );
}
