// `/learn` in the composer (specs/skill-suggestions.md, "/learn"): asks the local Host for a learn
// review of this task. The proposal appears as the usual suggestion card; nothing is sent to the
// task and nothing is written until the user saves it.
import { useCallback, useMemo } from "react";
import type { ISkillSuggestionService } from "@orvlet/services";
import type { RequestedSkillReviewResult } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import type { AppSlashCommand } from "@/slashCommandHelpers.js";

const LEARN_WAIT_MS = 150_000;

export function describeLearnOutcome(result: RequestedSkillReviewResult): string {
  switch (result.outcome) {
    case "suggested":
      return "A suggestion from /learn is ready above the composer.";
    case "none":
      return "No correction worth keeping was found.";
    case "no-model":
      return "/learn needs a model: set a Title generation or Context compaction model, or pick a model for this task.";
    case "cancelled":
      return "/learn was cancelled.";
    default:
      return "/learn could not finish. Try again.";
  }
}

export async function requestLearnReview(
  service: ISkillSuggestionService,
  task: { taskId: string; workspacePath: string; workspaceIdentity?: string },
  notify: (message: string, options?: { variant: "warning" }) => void = (message, options) => void toast(message, options),
): Promise<void> {
  const requestedAt = Date.now();
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const subscription = service.onDidChangeState((state) => {
    const result = state.lastRequestedReview;
    if (settled || !result || result.taskId !== task.taskId || result.at < requestedAt) return;
    settled = true;
    clearTimeout(timer);
    subscription.dispose();
    notify(describeLearnOutcome(result));
  });
  timer = setTimeout(() => {
    settled = true;
    subscription.dispose();
  }, LEARN_WAIT_MS);
  try {
    const result = await service.requestReview({ ...task, mode: "learn" });
    if (!result.accepted) {
      settled = true;
      clearTimeout(timer);
      subscription.dispose();
      notify(
        result.reason === "pending-suggestion"
          ? "This task already has a suggestion waiting. Save or dismiss it first."
          : result.reason === "review-running"
            ? "A review of this task is already running."
            : "/learn needs a local project.",
      );
      return;
    }
    notify("Looking for corrections to learn from…");
  } catch (error) {
    settled = true;
    clearTimeout(timer);
    subscription.dispose();
    logger.warn("[learn] review request failed", error);
    notify("/learn could not start.", { variant: "warning" });
  }
}

export function useLearnCommand(input: {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  cliSlashCommandNames: ReadonlySet<string>;
  temporary: boolean;
  activeWork: boolean;
}): { appCommands: AppSlashCommand[]; handleCommandText: (text: string, attachments: number) => "sent" | "blocked" | null } {
  const { sessionId, workspacePath, workspaceIdentity, remoteSessionId, cliSlashCommandNames, temporary, activeWork } = input;
  const services = useOptionalBaseWorkspaceServices();
  const local = isLocalAuthoringTarget({ ...(workspaceIdentity ? { workspaceIdentity } : {}), remoteSessionId: remoteSessionId ?? null });
  const service = local ? (services?.skillSuggestionService ?? null) : null;
  const available = Boolean(sessionId) && !cliSlashCommandNames.has("learn");

  const run = useCallback((): "sent" | "blocked" => {
    if (!sessionId) return "blocked";
    if (temporary) {
      toast("/learn is not available in temporary chats.");
      return "blocked";
    }
    if (!service) {
      toast("/learn needs a local project.");
      return "blocked";
    }
    if (activeWork) {
      toast("Wait for this task to finish or stop it before /learn.");
      return "blocked";
    }
    void requestLearnReview(service, { taskId: sessionId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
    return "sent";
  }, [activeWork, service, sessionId, temporary, workspaceIdentity, workspacePath]);

  const handleCommandText = useCallback(
    (text: string, attachments: number): "sent" | "blocked" | null => {
      if (!available || !/^\/learn\s*$/iu.test(text.trim())) return null;
      if (attachments > 0) {
        toast("/learn does not take attachments.");
        return "blocked";
      }
      return run();
    },
    [available, run],
  );

  const appCommands = useMemo<AppSlashCommand[]>(
    () =>
      available && service && !temporary
        ? [
            {
              value: "learn",
              description: "Turn corrections you gave in this task into project rules or skill fixes, for you to review",
              keywords: ["learn", "rules", "corrections", "agents.md", "skill", "remember"],
              run: () => void run(),
            },
          ]
        : [],
    [available, run, service, temporary],
  );

  return { appCommands, handleCommandText };
}
