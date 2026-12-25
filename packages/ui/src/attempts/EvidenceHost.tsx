// Owns the walkthrough dialog (specs/task-walkthrough.md), the replay dialog (specs/session-replay.md)
// and the attempt dialogs (specs/attempts.md)
// and answers requests from menus, the sidebar and the Agent Manager.
import { useEffect, useState } from "react";
import { addEvidenceRequestListener, type EvidenceRequest } from "@/attempts/evidenceRequests.js";
import { AttemptCompareDialog } from "@/attempts/AttemptCompareDialog.js";
import { ReviewSurface } from "@/attempts/ReviewSurface.js";
import { MixtureOfAgentsDialog } from "@/attempts/MixtureOfAgentsDialog.js";
import { TaskWalkthroughDialog } from "@/walkthrough/TaskWalkthroughDialog.js";
import { SessionReplayDialog } from "@/replay/SessionReplayDialog.js";

export function EvidenceHost({
  onOpenTask,
}: {
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string, remoteSessionId?: string) => void;
}) {
  const [request, setRequest] = useState<EvidenceRequest | null>(null);
  useEffect(() => addEvidenceRequestListener(setRequest), []);
  if (!request) return null;
  const close = () => setRequest(null);
  switch (request.kind) {
    case "walkthrough":
      return (
        <TaskWalkthroughDialog
          taskId={request.taskId}
          {...(request.title ? { title: request.title } : {})}
          target={request.target}
          onClose={close}
        />
      );
    case "replay":
      return (
        <SessionReplayDialog
          key={`task:${request.taskId}:${request.exportOnLoad ? "export" : "view"}`}
          source={{
            kind: "task",
            taskId: request.taskId,
            ...(request.title ? { title: request.title } : {}),
            target: request.target,
            ...(request.exportOnLoad ? { exportOnLoad: true } : {}),
          }}
          onClose={close}
        />
      );
    case "replay-file":
      return (
        <SessionReplayDialog
          key={`file:${request.fileName}:${request.replay.generatedAt}`}
          source={{ kind: "file", replay: request.replay, fileName: request.fileName }}
          onClose={close}
        />
      );
    case "run-attempts":
      return (
        <ReviewSurface
          mode="boost"
          target={request.target}
          {...(request.prompt ? { initialPrompt: request.prompt } : {})}
          {...(request.boost ? { boost: request.boost } : {})}
          onClose={close}
          onStarted={(set) => setRequest({ kind: "compare-attempts", setId: set.setId, target: request.target })}
        />
      );
    case "review-revision":
      return (
        <ReviewSurface
          mode="revision"
          target={request.target}
          revision={request.revision}
          {...(request.taskId ? { taskId: request.taskId } : {})}
          {...(request.reviewers ? { reviewers: request.reviewers } : {})}
          {...(request.reviewModel ? { reviewModel: request.reviewModel } : {})}
          onClose={close}
        />
      );
    case "mixture-of-agents":
      return (
        <MixtureOfAgentsDialog
          target={request.target}
          prompt={request.prompt}
          {...(request.proposers ? { proposers: request.proposers } : {})}
          {...(request.aggregator ? { aggregator: request.aggregator } : {})}
          {...(request.currentModel ? { currentModel: request.currentModel } : {})}
          onClose={close}
        />
      );
    case "compare-attempts":
      return (
        <AttemptCompareDialog
          setId={request.setId}
          onClose={close}
          onOpenTask={(workspacePath, taskId) => {
            close();
            onOpenTask(workspacePath, taskId);
          }}
        />
      );
  }
}
