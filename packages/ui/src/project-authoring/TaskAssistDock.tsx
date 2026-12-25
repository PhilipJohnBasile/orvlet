// Above the composer of a local task: its Second look note (specs/second-look.md), its recipe run
// status (specs/recipes.md), its loop details
// (specs/task-loops.md) and a pending skill suggestion or running review
// (specs/skill-suggestions.md). Renders nothing otherwise.
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { RecipeRunStatus, useTaskRecipeRun } from "@/project-authoring/RecipeRunStatus.js";
import {
  SkillReviewIndicator,
  SkillSuggestionCard,
  useSkillSuggestionState,
} from "@/project-authoring/SkillSuggestionCard.js";
import { TaskLoopPanel } from "@/task-loops/TaskLoopStatus.js";
import { SecondLookNote, SecondOpinionNote, useSecondLookState } from "@/project-authoring/SecondLookNote.js";
import { useTaskLoop } from "@/task-loops/useTaskLoop.js";

export function TaskAssistDock({
  sessionId,
  workspaceIdentity,
  remoteSessionId,
}: {
  sessionId: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const local = isLocalAuthoringTarget({ workspaceIdentity, remoteSessionId: remoteSessionId ?? null });
  const recipeService = local ? (services?.recipeService ?? null) : null;
  const suggestionService = local ? (services?.skillSuggestionService ?? null) : null;
  const run = useTaskRecipeRun(recipeService, sessionId);
  const loopService = local ? (services?.taskLoopService ?? null) : null;
  const loop = useTaskLoop(loopService, sessionId);
  const state = useSkillSuggestionState(suggestionService);
  const suggestion = state?.suggestions.find((entry) => entry.taskId === sessionId) ?? null;
  const reviewing = state?.reviews.some((review) => review.taskId === sessionId) ?? false;
  // Second look (specs/second-look.md): the task's note, when the project has it on.
  const secondLookService = local ? (services?.secondLookService ?? null) : null;
  const secondLook = useSecondLookState(secondLookService);
  const note = secondLook?.notes.find((entry) => entry.taskId === sessionId) ?? null;
  const opinion = secondLook?.opinions?.find((entry) => entry.taskId === sessionId) ?? null;
  if (!run && !suggestion && !reviewing && !loop && !note && !opinion) return null;
  return (
    <div className="px-4" data-testid="task-assist-dock">
      {secondLookService && opinion ? <SecondOpinionNote service={secondLookService} opinion={opinion} /> : null}
      {secondLookService && note ? <SecondLookNote service={secondLookService} note={note} /> : null}
      {recipeService && run ? <RecipeRunStatus service={recipeService} run={run} /> : null}
      {loopService && loop ? <TaskLoopPanel service={loopService} loop={loop} /> : null}
      {suggestionService && suggestion ? (
        <SkillSuggestionCard
          key={suggestion.id}
          service={suggestionService}
          skillsService={services?.skillsService ?? null}
          suggestion={suggestion}
        />
      ) : null}
      {suggestionService && !suggestion && reviewing ? <SkillReviewIndicator service={suggestionService} taskId={sessionId} /> : null}
    </div>
  );
}
