// Composer wiring of /fresh, /clone and /handoff (specs/session-continuation-commands.md).
import { useCallback, useMemo } from "react";
import { parseTaskContinuationCommand } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useOrvletAgentService } from "@/hooks/useOrvletAgentService.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { readHandoffWorkspaceMarker } from "@/v4/handoffWorkspaceMarker.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { requestForkSession } from "@/lib/taskQuickActionEvents.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";
import {
  CONTINUE_IN_WORKTREE_APP_COMMAND,
  parseContinueInWorktreeCommand,
  refuseContinueInWorktree,
} from "@/v4/continueInWorktree.js";
import { requestContinueInWorktree } from "@/v4/continueInWorktreeEvents.js";
import {
  refuseTaskContinuation,
  runTaskContinuation,
  SESSION_CONTINUATION_APP_COMMANDS,
  type TaskContinuationDeps,
} from "@/v4/sessionContinuation.js";

export interface SessionContinuationInput {
  /** Null for a new-task draft: the commands are not offered there. */
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  /** A CLI or custom command of the same name wins. */
  cliSlashCommandNames: ReadonlySet<string>;
  temporary: boolean;
  activeWork: boolean;
}

export function useSessionContinuationCommands(input: SessionContinuationInput) {
  const { sessionId, workspacePath, workspaceIdentity, remoteSessionId, cliSlashCommandNames, temporary, activeWork } = input;
  const agent = useOrvletAgentService(workspacePath, remoteSessionId, workspaceIdentity);
  const { gitService, fileService } = useWorkspaceServices(workspacePath, remoteSessionId, workspaceIdentity);

  /** Runs a typed command; null when the text is not one of them (it is then sent as usual). */
  const handleCommandText = useCallback(
    (text: string, attachments: number): "sent" | "blocked" | null => {
      if (!sessionId) return null;
      // `/worktree [next step]` (specs/worktrees.md): opens its confirmation dialog; a same-named command wins.
      const worktree = cliSlashCommandNames.has("worktree") ? null : parseContinueInWorktreeCommand(text);
      if (worktree) {
        const refusal = refuseContinueInWorktree({
          attachments,
          temporary,
          activeWork,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
        });
        if (refusal) {
          toast(refusal);
          return "blocked";
        }
        if (!requestContinueInWorktree({ workspacePath, sessionId, ...worktree })) {
          toast("Could not open the worktree dialog in this window.");
          return "blocked";
        }
        return "sent";
      }
      const command = parseTaskContinuationCommand(text);
      if (!command) return null;
      if (command.kind !== "invalid" && cliSlashCommandNames.has(command.kind)) return null;
      if (command.kind === "invalid") {
        if (cliSlashCommandNames.has("clone")) return null;
        toast(command.message);
        return "blocked";
      }
      // /clone forks at the latest finished turn through the Fork Session path; it is handled only
      // when such a turn exists (specs/task-quick-actions.md §8).
      const cloned = command.kind === "clone" && !temporary && attachments === 0 && requestForkSession({ taskId: sessionId });
      const refusal = refuseTaskContinuation({ kind: command.kind, attachments, temporary, activeWork, hasFinishedTurn: cloned });
      if (refusal) {
        toast(refusal);
        return "blocked";
      }
      if (command.kind === "clone") return "sent";
      const deps: TaskContinuationDeps = {
        readSession: (params) => agent.readSession(params),
        generateWorkspaceText: (params) => agent.generateWorkspaceText(params),
        readWorkspaceMarker: (target, touchedPaths) =>
          readHandoffWorkspaceMarker({ gitService, fileService }, target.workspacePath, touchedPaths),
        writeHandoffFile: async (target, { relativeFilePath, markdown }) => {
          const cleanRel = relativeFilePath.replace(/^\/+/u, "");
          const filePath = `${target.workspacePath.replace(/\/+$/u, "")}/${cleanRel}`;
          const saved = await fileService.writeWorkspaceTextFile({
            workspaceRoot: target.workspacePath,
            ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
            path: filePath,
            content: markdown,
            expectedSha256: "",
            create: true,
            overwrite: true,
          });
          if (saved.status !== "saved") {
            throw new Error(
              saved.status === "refused" ? saved.message : "Could not write the handoff brief.",
            );
          }
          return { filePath };
        },
        startTask: requestStartSuggestedTask,
        notify: (message) => toast(message),
      };
      // The target is captured now; the summary may finish after the user opened another task.
      const target = {
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        sessionId,
      };
      void runTaskContinuation(deps, target, command);
      return "sent";
    },
    [activeWork, agent, cliSlashCommandNames, fileService, gitService, remoteSessionId, sessionId, temporary, workspaceIdentity, workspacePath],
  );

  const appCommands = useMemo<AppSlashCommand[]>(() => {
    if (!sessionId) return [];
    return [...SESSION_CONTINUATION_APP_COMMANDS, CONTINUE_IN_WORKTREE_APP_COMMAND]
      .filter((command) => !cliSlashCommandNames.has(command.value))
      .map(
      (command) =>
        "insertText" in command
          ? { value: command.value, description: command.description, keywords: command.keywords, insertText: command.insertText, run: () => {} }
          : { value: command.value, description: command.description, keywords: command.keywords, run: () => void handleCommandText(`/${command.value}`, 0) },
    );
  }, [cliSlashCommandNames, handleCommandText, sessionId]);

  return useMemo(() => ({ appCommands, handleCommandText }), [appCommands, handleCommandText]);
}
