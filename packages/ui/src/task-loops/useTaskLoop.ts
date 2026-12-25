// The latest loop of a task, kept in sync with the Local Host's snapshots (specs/task-loops.md).
import { useEffect, useRef, useState } from "react";
import type { TaskLoopSnapshot } from "@orvlet/shared";
import type { ITaskLoopService } from "@orvlet/services";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { describeTaskLoopFinal, isGoodTaskLoopEnd, isTaskLoopActive } from "./taskLoopModel.js";

/** The loop service for a task of a local workspace, or null (remote tasks have no loops). */
export function useTaskLoopService(target: { workspaceIdentity?: string; remoteSessionId?: string | null }): ITaskLoopService | null {
  const services = useOptionalBaseWorkspaceServices();
  const local = isLocalAuthoringTarget({
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    remoteSessionId: target.remoteSessionId ?? null,
  });
  return local ? (services?.taskLoopService ?? null) : null;
}

export function useTaskLoop(
  service: ITaskLoopService | null,
  taskId: string | null,
  options: { announce?: boolean } = {},
): TaskLoopSnapshot | null {
  const [loop, setLoop] = useState<TaskLoopSnapshot | null>(null);
  const announced = useRef(new Set<string>());
  const announce = options.announce === true;
  useEffect(() => {
    setLoop(null);
    if (!service || !taskId) return;
    let disposed = false;
    const accept = (next: TaskLoopSnapshot, live: boolean) => {
      if (disposed || next.taskId !== taskId) return;
      setLoop((current) =>
        !current || current.loopId === next.loopId || next.startedAt >= current.startedAt ? next : current,
      );
      const key = `${next.loopId}:${next.status}`;
      if (announce && live && !isTaskLoopActive(next.status) && !announced.current.has(key)) {
        announced.current.add(key);
        toast(describeTaskLoopFinal(next), {
          variant: isGoodTaskLoopEnd(next) ? "info" : "warning",
          dedupeKey: `task-loop:${key}`,
        });
      }
    };
    const subscription = service.onDidChangeLoop((next) => accept(next, true));
    void service
      .listLoops()
      .then((loops) => loops.filter((entry) => entry.taskId === taskId).forEach((entry) => accept(entry, false)))
      .catch((error: unknown) => logger.warn("[task-loops] could not list loops", error));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [announce, service, taskId]);
  return loop;
}
