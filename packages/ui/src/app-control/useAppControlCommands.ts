// App control commands of the agent for this window (specs/app-control-tools.md). The Host that runs
// a task relays approved view and settings commands on the workspace event channel; only the App of
// the same workspace key applies them, through the host callbacks, and answers the Host.
import { useEffect, useRef } from "react";
import type { IOrvletTaskService } from "@orvlet/services";
import type { OrvletWorkspaceEvent } from "@orvlet/shared";
import {
  runAppControlCommand,
  type AppControlApplyResult,
  type AppControlWindowHost,
} from "@/app-control/appControlCommands.js";
import { logger } from "@/logger.js";

type AppControlTaskService = Pick<IOrvletTaskService, "onDynamicWorkspaceEvent" | "completeAppControlCommand">;

function workspaceKeyOf(scope: { workspacePath: string; workspaceIdentity?: string }): string {
  return scope.workspaceIdentity?.trim() || scope.workspacePath;
}

export function useAppControlCommands(params: {
  taskService: AppControlTaskService | null | undefined;
  workspacePath: string;
  workspaceIdentity?: string;
  host: AppControlWindowHost;
}): void {
  const { taskService, workspacePath } = params;
  const workspaceIdentity = params.workspaceIdentity?.trim() || undefined;
  const hostRef = useRef({ host: params.host, workspaceKey: workspaceKeyOf(params) });
  hostRef.current = { host: params.host, workspaceKey: workspaceKeyOf(params) };

  useEffect(() => {
    if (!taskService || !workspacePath) return;
    const ownKey = workspaceKeyOf({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
    const disposable = taskService.onDynamicWorkspaceEvent({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    })((event: OrvletWorkspaceEvent) => {
      if (event.type !== "workspace_app_control_command") return;
      // Only this workspace's commands; a same-path command of another remote identity is ignored.
      const currentHost = hostRef.current;
      if (workspaceKeyOf(event) !== ownKey || currentHost.workspaceKey !== ownKey) return;
      void (async () => {
        let result: AppControlApplyResult;
        try {
          result = await runAppControlCommand(event.command, currentHost.host);
        } catch (error) {
          logger.warn("[app-control] applying a command failed", error);
          result = { ok: false, message: "The window could not apply the change." };
        }
        await taskService
          .completeAppControlCommand({
            commandId: event.commandId,
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
            ok: result.ok,
            message: result.message.slice(0, 500),
            ...(result.taskWorkspace ? { taskWorkspace: result.taskWorkspace } : {}),
            ...(result.taskQueue ? { taskQueue: result.taskQueue } : {}),
            ...(result.taskPending ? { taskPending: result.taskPending } : {}),
            ...(result.settings ? { settings: result.settings } : {}),
          })
          .catch((error: unknown) => logger.warn("[app-control] answering the Host failed", error));
      })();
    });
    return () => disposable.dispose();
  }, [taskService, workspaceIdentity, workspacePath]);
}
