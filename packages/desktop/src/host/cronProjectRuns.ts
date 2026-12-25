// One scheduled task in several projects (ledger row 1908; specs/scheduled-tasks.md, "Several
// projects"). The run's first project is started by the ordinary dispatch; every other project of
// the task gets its own task here, in that project's workspace, with the same prompt, model and mode.
// Each project's start and end are recorded as one row of the run, so the run history shows a result
// per project. A project that cannot start fails alone: the others still run.
import type { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import {
  automationProjectKey,
  type OrvletAutomationProjectTarget,
  type OrvletAutomationRunProject,
} from "@orvlet/shared/automation-types";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import type { OrvletTaskMode, TraceId } from "@orvlet/shared/orvlet-task-types-core";
import { deliverCronRunPrompt } from "./cronRunTask.js";

export interface ProjectRunStore {
  setRunProjectResult(params: {
    runId: string;
    project: OrvletAutomationProjectTarget;
    sessionId?: string | null;
    outcome?: OrvletAutomationRunProject["outcome"] | null;
    error?: string | null;
  }): Promise<void>;
}

type ProjectTaskService = Pick<
  IOrvletTaskService,
  "createTask" | "resumeTask" | "setAutomationSessionConfig" | "setConfigOption" | "sendPrompt" | "onDynamicTaskTerminalOutcome" | "setTaskUnread"
>;

/** The trace id the project's prompt is sent under; the outcome subscription matches on it. */
export function projectRunTraceId(runId: string, project: OrvletAutomationProjectTarget): TraceId {
  return `${runId}:project:${encodeURIComponent(automationProjectKey(project))}` as TraceId;
}

export interface FanOutProjectRunsParams {
  runId: string;
  automationId: string;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  mode?: OrvletTaskMode;
  modelSelection: ModelSelection;
  /** The projects other than the one the ordinary dispatch started. */
  projects: readonly OrvletAutomationProjectTarget[];
  store: ProjectRunStore;
  /** The task service of a project's workspace; throws when its Host is not connected. */
  resolveTaskService(project: OrvletAutomationProjectTarget): ProjectTaskService;
  /** Keeps the outcome subscription until the project's task ends. */
  keepSubscription(key: string, dispose: () => void): void;
  releaseSubscription(key: string): void;
  logWarn(message: string, error?: unknown): void;
}

/** Starts the task of every other project; resolves when each one has started or failed to start. */
export async function fanOutProjectRuns(params: FanOutProjectRunsParams): Promise<void> {
  for (const project of params.projects) {
    const traceId = projectRunTraceId(params.runId, project);
    let subscriptionKey: string | null = null;
    try {
      const service = params.resolveTaskService(project);
      const task = await deliverCronRunPrompt({
        orvletTaskService: service,
        automationId: params.automationId,
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        mode: params.mode,
        traceId,
        modelSelection: params.modelSelection,
        prompt: params.prompt,
        outputSchema: params.outputSchema,
        onTaskReady: ({ taskId }) => {
          subscriptionKey = `${taskId}\u0000${traceId}`;
          void params.store.setRunProjectResult({ runId: params.runId, project, sessionId: taskId, outcome: "running" }).catch((error: unknown) => params.logWarn("project run start was not recorded", error));
          const disposable = service.onDynamicTaskTerminalOutcome(taskId)((result) => {
            if (result.inputId !== traceId) return;
            void params.store
              .setRunProjectResult({ runId: params.runId, project, outcome: result.outcome, error: result.error ?? null })
              .catch((error: unknown) => params.logWarn("project run outcome was not recorded", error));
            // Like the first project, a finished scheduled task is unread until the user opens it.
            void service
              .setTaskUnread({ taskId, workspacePath: project.workspacePath, ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}), unread: true })
              .catch((error: unknown) => params.logWarn("project run unread mark was not set", error));
            if (subscriptionKey) params.releaseSubscription(subscriptionKey);
          });
          params.keepSubscription(subscriptionKey, () => disposable.dispose());
        },
      });
      void task;
    } catch (error) {
      if (subscriptionKey) params.releaseSubscription(subscriptionKey);
      const message = error instanceof Error ? error.message : String(error);
      params.logWarn(`project run failed to start runId=${params.runId} project=${automationProjectKey(project)}`, error);
      await params.store
        .setRunProjectResult({ runId: params.runId, project, outcome: "failed_to_dispatch", error: message })
        .catch((storeError: unknown) => params.logWarn("project run failure was not recorded", storeError));
    }
  }
}
