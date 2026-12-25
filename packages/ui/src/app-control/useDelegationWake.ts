// Row 3027: a task that delegated work to a linked environment is woken with the result when the delegated task ends
// (specs/peer-environments.md, "Delegation"). Main keeps the durable journal and its `delivered` flag; this window sends the
// outcome to the parent thread as an ordinary message, then tells Main it was delivered, so a restart neither loses nor
// repeats a wake. A parent that belongs to another workspace is left for that workspace's window.
import { useEffect } from "react";
import type { TraceId } from "@orvlet/shared";
import type { DelegationRecord } from "@orvlet/shared/peer-environments";
import type { IOrvletTaskService } from "@orvlet/services";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

const RESCAN_MS = 15_000;

export function delegationWakeMessage(record: DelegationRecord, machineName: string): string {
  const head = `The task you delegated to ${machineName} ${record.state === "done" ? "finished" : "did not finish"}.`;
  const body = record.state === "done" ? `Result:\n${record.result ?? "(no message)"}` : `Reason: ${record.failure ?? "unknown"}`;
  return `${head}\nYour request: ${record.prompt.slice(0, 500)}\n${body}`;
}

export type DelegationWakeTaskService = Pick<IOrvletTaskService, "sendPrompt" | "resumeTask">;

/**
 * Delivers one finished delegation to its parent task. The parent is resumed first: after an app restart the
 * parent's session target is not loaded yet, and `sendPrompt` cannot route to a task whose session was never
 * opened. A resume failure is not fatal: the target may already be loaded, so the send is still attempted.
 */
export async function wakeDelegatedTask(params: {
  taskService: DelegationWakeTaskService;
  record: DelegationRecord;
  machineName: string;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
  traceId: TraceId;
}): Promise<void> {
  const { taskService, record, machineName, workspacePath, workspaceIdentity, workspaceRemoteSessionId, traceId } = params;
  const route = {
    taskId: record.parentTaskId,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
  try {
    await taskService.resumeTask(route);
  } catch (error) {
    logger.warn("[delegation] the parent task could not be resumed before its wake; sending anyway", error);
  }
  await taskService.sendPrompt({
    ...route,
    ...(workspaceRemoteSessionId ? { remoteSessionId: workspaceRemoteSessionId } : {}),
    traceId,
    content: delegationWakeMessage(record, machineName),
    clientMode: "desktop-continuous",
  });
}

export function useDelegationWake(params: {
  taskService: DelegationWakeTaskService | null | undefined;
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}): void {
  const platform = useOptionalPlatform();
  const { taskService, workspacePath, workspaceIdentity, workspaceRemoteSessionId } = params;
  useEffect(() => {
    const query = platform?.peerEnvironmentsQuery;
    const act = platform?.peerEnvironmentsAct;
    if (!query || !act || !taskService || !workspacePath) return undefined;
    let disposed = false;
    const inflight = new Set<string>();
    const scan = async () => {
      let delegations: DelegationRecord[] = [];
      let names = new Map<string, string>();
      try {
        const answer = await query({ type: "delegations" });
        if (answer.type !== "delegations") return;
        delegations = answer.records;
        const placement = await query({ type: "placement" });
        if (placement.type === "placement") names = new Map(placement.rows.map((row) => [row.environmentId, row.name]));
      } catch {
        return;
      }
      for (const record of delegations) {
        if (disposed || record.delivered || (record.state !== "done" && record.state !== "failed")) continue;
        if (record.parentTaskId === "settings" || inflight.has(record.id)) continue;
        inflight.add(record.id);
        try {
          await wakeDelegatedTask({
            taskService,
            record,
            machineName: names.get(record.linkId) ?? "the other machine",
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
            traceId: crypto.randomUUID() as TraceId,
          });
          await act({ type: "markDelegationDelivered", id: record.id });
        } catch (error) {
          logger.warn("[delegation] wake not delivered from this window", error);
        } finally {
          inflight.delete(record.id);
        }
      }
    };
    void scan();
    const timer = setInterval(() => void scan(), RESCAN_MS);
    const dispose = platform?.onPeerEnvironmentsStateChanged?.(() => void scan());
    return () => {
      disposed = true;
      clearInterval(timer);
      dispose?.();
    };
  }, [platform, taskService, workspacePath, workspaceIdentity, workspaceRemoteSessionId]);
}
