// Answers "Open in terminal" (specs/terminal-handoff.md): asks the Local Host to hand the task to
// the terminal, then opens the side-pane terminal tab that runs the Orvlet TUI for it. The Host
// owns the state and the program; this component only routes the request.
import { useEffect, useRef } from "react";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { addTerminalHandoffRequestListener } from "@/terminal-handoff/terminalHandoffRequests.js";

const WORKSPACE_SWITCH_WAIT_MS = 3_000;

export interface OpenHandoffTerminalRequest {
  handoffId: string;
  title: string;
  cwd: string;
}

export function TerminalHandoffHost({
  currentWorkspaceKey,
  onOpenTask,
  onOpenHandoffTerminal,
}: {
  currentWorkspaceKey: string | null;
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  onOpenHandoffTerminal: (request: OpenHandoffTerminalRequest) => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const service = services?.terminalHandoffService ?? null;
  // The side pane belongs to the visible workspace: read the latest opener after switching to the task.
  const latest = useRef({ currentWorkspaceKey, onOpenTask, onOpenHandoffTerminal });
  latest.current = { currentWorkspaceKey, onOpenTask, onOpenHandoffTerminal };

  useEffect(
    () =>
      addTerminalHandoffRequestListener((request) => {
        void (async () => {
          const { target, taskId } = request;
          if (!isLocalAuthoringTarget(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {})) {
            toast("Open in terminal needs a local project.", { variant: "warning" });
            return;
          }
          if (!service) {
            toast("Open in terminal is not available in this window.", { variant: "warning" });
            return;
          }
          const key = target.workspaceIdentity?.trim() || target.workspacePath;
          if (latest.current.currentWorkspaceKey !== key) {
            latest.current.onOpenTask(target.workspacePath, taskId, target.workspaceIdentity);
            const deadline = Date.now() + WORKSPACE_SWITCH_WAIT_MS;
            while (latest.current.currentWorkspaceKey !== key && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
          }
          try {
            const entry = await service.begin({
              workspacePath: target.workspacePath,
              ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
              taskId,
            });
            latest.current.onOpenHandoffTerminal({
              handoffId: entry.handoffId,
              title: `Orvlet: ${request.title?.trim() || "task"}`,
              cwd: target.workspacePath,
            });
          } catch (error) {
            logger.warn("[terminal-handoff] could not open the task in the terminal", { taskId });
            toast(errorText(error), { variant: "warning" });
          }
        })();
      }),
    [service],
  );
  return null;
}
