// Owns the project authoring dialogs (specs/project-knowledge.md, specs/recipes.md) and answers
// requests from menus and the command palette.
import { useExperimentalWorkspaceTools } from "@/hooks/useSettingService.js";
import { lazy, Suspense, useEffect, useState } from "react";
import {
  addProjectAuthoringListener,
  projectBriefingDialogKey,
  type ProjectAuthoringRequest,
  type ProjectAuthoringTarget,
} from "@/project-authoring/projectAuthoringRequests.js";

const MeetingsDialog = lazy(() =>
  import("@/meetings/MeetingsDialog.js").then((m) => ({ default: m.MeetingsDialog })),
);
const ProjectKnowledgeDialog = lazy(() =>
  import("@/project-authoring/ProjectKnowledgeDialog.js").then((m) => ({ default: m.ProjectKnowledgeDialog })),
);
const RecipeLaunchDialog = lazy(() =>
  import("@/project-authoring/RecipeLaunchDialog.js").then((m) => ({ default: m.RecipeLaunchDialog })),
);
const SaveRecipeDialog = lazy(() =>
  import("@/project-authoring/SaveRecipeDialog.js").then((m) => ({ default: m.SaveRecipeDialog })),
);
const ImportTaskDialog = lazy(() =>
  import("@/project-authoring/ImportTaskDialog.js").then((m) => ({ default: m.ImportTaskDialog })),
);
const ReviewGuideDialog = lazy(() =>
  import("@/project-authoring/ReviewGuideDialog.js").then((m) => ({ default: m.ReviewGuideDialog })),
);
const PublishRepositoryDialog = lazy(() =>
  import("@/project-authoring/PublishRepositoryDialog.js").then((m) => ({ default: m.PublishRepositoryDialog })),
);
const CheckoutPullRequestDialog = lazy(() =>
  import("@/project-authoring/CheckoutPullRequestDialog.js").then((m) => ({ default: m.CheckoutPullRequestDialog })),
);
const DocumentTemplateGalleryDialog = lazy(() =>
  import("@/documents/DocumentTemplateGalleryDialog.js").then((m) => ({ default: m.DocumentTemplateGalleryDialog })),
);
const MultiRepositoryMigrationDialogHost = lazy(() =>
  import("@/project-authoring/MultiRepositoryMigrationDialog.js").then((m) => ({
    default: m.MultiRepositoryMigrationDialogHost,
  })),
);
const RunnerTasksDialog = lazy(() =>
  import("@/runner-tasks/RunnerTasksDialog.js").then((m) => ({ default: m.RunnerTasksDialog })),
);
const ProjectBriefingDialog = lazy(() =>
  import("@/project-briefing/ProjectBriefingDialog.js").then((m) => ({ default: m.ProjectBriefingDialog })),
);
const FlashcardDecksDialog = lazy(() =>
  import("@/learning/FlashcardDecksDialog.js").then((m) => ({ default: m.FlashcardDecksDialog })),
);
const LearningPlansDialog = lazy(() =>
  import("@/learning/LearningPlansDialog.js").then((m) => ({ default: m.LearningPlansDialog })),
);
const CareerWorkspaceDialog = lazy(() =>
  import("@/career/CareerWorkspaceDialog.js").then((m) => ({ default: m.CareerWorkspaceDialog })),
);
const TaskEvidenceDialog = lazy(() =>
  import("@/task-evidence/TaskEvidenceDialog.js").then((m) => ({ default: m.TaskEvidenceDialog })),
);
const LessonsDialog = lazy(() =>
  import("@/lessons/LessonsDialog.js").then((m) => ({ default: m.LessonsDialog })),
);
const RoleBudgetDialog = lazy(() =>
  import("@/role-budget/RoleBudgetDialog.js").then((m) => ({ default: m.RoleBudgetDialog })),
);
const GuardianLinkDialog = lazy(() =>
  import("@/guardian/GuardianLinkDialog.js").then((m) => ({ default: m.GuardianLinkDialog })),
);
const FinanceDashboardDialog = lazy(() =>
  import("@/finance/FinanceDashboardDialog.js").then((m) => ({ default: m.FinanceDashboardDialog })),
);
const EncounterReviewDialog = lazy(() =>
  import("@/encounter-review/EncounterReviewDialog.js").then((m) => ({ default: m.EncounterReviewDialog })),
);
const ContinuingEducationDialog = lazy(() =>
  import("@/continuing-education/ContinuingEducationDialog.js").then((m) => ({
    default: m.ContinuingEducationDialog,
  })),
);

export function ProjectAuthoringHost({
  onOpenTask,
  onStartTask,
}: {
  onOpenTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  /** Starts and sends a new task with this first message in the target project. */
  onStartTask?: (prompt: string, target: ProjectAuthoringTarget) => void;
}) {
  const experimentalTools = useExperimentalWorkspaceTools();
  const [request, setRequest] = useState<ProjectAuthoringRequest | null>(null);

  useEffect(() => addProjectAuthoringListener(next => {
    if (experimentalTools || (next.kind !== "career-workspace" && next.kind !== "lessons")) setRequest(next);
  }), [experimentalTools]);

  if (!request || (!experimentalTools && (request.kind === "career-workspace" || request.kind === "lessons"))) return null;
  const close = () => setRequest(null);
  const renderDialog = () => {
    switch (request.kind) {
      case "meetings":
        return <MeetingsDialog key={projectBriefingDialogKey(request.target)} target={request.target} menu={request.menu} onClose={close} />;
      case "task-evidence":
        return <TaskEvidenceDialog key={`${projectBriefingDialogKey(request.target)}:${request.taskId}`} taskId={request.taskId} {...request.target} onClose={close} />;
      case "project-briefing":
        return <ProjectBriefingDialog key={projectBriefingDialogKey(request.target, request.remoteSessionId)} open onOpenChange={(open) => { if (!open) close(); }} {...request.target} remoteSessionId={request.remoteSessionId} />;
      case "knowledge":
        return <ProjectKnowledgeDialog target={request.target} onClose={close} />;
      case "recipe-launch":
        return (
          <RecipeLaunchDialog
            target={request.target}
            onClose={close}
            onStarted={(taskId) => onOpenTask(request.target.workspacePath, taskId, request.target.workspaceIdentity)}
          />
        );
      case "save-recipe":
        return <SaveRecipeDialog target={request.target} taskId={request.taskId} onClose={close} />;
      case "import-task":
        return (
          <ImportTaskDialog
            target={request.target}
            onClose={close}
            onImported={(target, taskId) => onOpenTask(target.workspacePath, taskId, target.workspaceIdentity)}
          />
        );
      case "document-template":
        return onStartTask ? (
          <DocumentTemplateGalleryDialog onClose={close} onStart={(prompt) => onStartTask(prompt, request.target)} />
        ) : null;
      case "multi-repository-migration":
        return <MultiRepositoryMigrationDialogHost target={request.target} remoteSessionId={request.remoteSessionId} onClose={close} onOpenTask={onOpenTask} />;
      case "flashcard-decks":
        return (
          <FlashcardDecksDialog
            key={`${projectBriefingDialogKey(request.target)}:${request.taskId}:${request.deckId ?? ""}`}
            target={request.target}
            taskId={request.taskId}
            {...(request.deckId ? { initialDeckId: request.deckId } : {})}
            onClose={close}
          />
        );
      case "learning-plans":
        return (
          <LearningPlansDialog
            key={projectBriefingDialogKey(request.target)}
            target={request.target}
            {...(request.suggestion ? { suggestion: request.suggestion } : {})}
            onClose={close}
          />
        );
      case "career-workspace":
        return (
          <CareerWorkspaceDialog
            key={projectBriefingDialogKey(request.target)}
            target={request.target}
            {...(request.suggestion ? { suggestion: request.suggestion } : {})}
            onClose={close}
          />
        );
      case "lessons":
        return <LessonsDialog key={projectBriefingDialogKey(request.target)} target={request.target} onClose={close} />;
      case "role-budget":
        return <RoleBudgetDialog onClose={close} />;
      case "guardian-link":
        return <GuardianLinkDialog onClose={close} />;
      case "finance-dashboard":
        return <FinanceDashboardDialog key={projectBriefingDialogKey(request.target)} target={request.target} onClose={close} />;
      case "encounter-review":
        return <EncounterReviewDialog key={projectBriefingDialogKey(request.target)} target={request.target} onClose={close} />;
      case "continuing-education":
        return <ContinuingEducationDialog onClose={close} />;
      case "runner-tasks":
        return <RunnerTasksDialog key={projectBriefingDialogKey(request.target)} target={request.target} onClose={close} />;
      case "review-guide":
        return (
          <ReviewGuideDialog
            target={request.target}
            number={request.number ?? 0}
            {...(request.initialTab ? { initialTab: request.initialTab } : {})}
            onClose={close}
          />
        );
      case "publish-repository":
        return <PublishRepositoryDialog target={request.target} onClose={close} />;
      case "checkout-pr":
        return (
          <CheckoutPullRequestDialog
            target={request.target}
            {...(request.pullRequest ? { initialPullRequest: request.pullRequest } : {})}
            onClose={close}
          />
        );
    }
  };
  return <Suspense fallback={null}>{renderDialog()}</Suspense>;
}
