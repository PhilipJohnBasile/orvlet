// The workspace-action calls of the environment service (specs/project-environments.md, "Repository actions and
// workspace overrides"): read and save a workspace's own list, and start the run-on-settle actions.
import type { EnvironmentRunSnapshot, ProjectEnvironmentAction, ProjectEnvironmentDefinition, ProjectEnvironmentState } from "@orvlet/shared";
import { z } from "zod";
import type { IEnvironmentService } from "./environment.js";
import { validateWorkspaceActionEntries, WorkspaceActionsError, type WorkspaceActionsStore } from "./environmentLocalActions.js";
import type { EnvironmentProcessRunner } from "./environmentProcessRunner.js";
import { buildRunEnv, EnvironmentRequestError, type LocalProject } from "./environmentWorkspace.js";

export function createWorkspaceActionOperations(deps: {
  store: WorkspaceActionsStore;
  resolveProject(ref: Parameters<IEnvironmentService["getWorkspaceActions"]>[0]): Promise<LocalProject>;
  describe(project: LocalProject): Promise<ProjectEnvironmentState>;
  requireTrustedDefinition(project: LocalProject): Promise<ProjectEnvironmentDefinition>;
  startActionRun(project: LocalProject, definition: ProjectEnvironmentDefinition, action: ProjectEnvironmentAction): Promise<EnvironmentRunSnapshot>;
}): Pick<IEnvironmentService, "getWorkspaceActions" | "setWorkspaceActions" | "runSettleActions"> {
  return {
    async getWorkspaceActions(ref) {
      return await deps.store.get((await deps.resolveProject(ref)).workspaceKey);
    },
    async setWorkspaceActions(params) {
      const project = await deps.resolveProject(params);
      try {
        await deps.store.set(project.workspaceKey, validateWorkspaceActionEntries(params.actions));
      } catch (error) {
        if (error instanceof WorkspaceActionsError) throw new EnvironmentRequestError(error.message);
        throw error;
      }
      return await deps.describe(project);
    },
    async runSettleActions(ref) {
      const project = await deps.resolveProject(ref);
      const definition = await deps.requireTrustedDefinition(project);
      const runs: EnvironmentRunSnapshot[] = [];
      for (const action of definition.actions.filter((entry) => entry.runOnSettle === true)) {
        runs.push(await deps.startActionRun(project, definition, action));
      }
      return runs;
    },
  };
}

const actionTaskSchema = z.object({ taskId: z.string().trim().min(1).max(256), remoteSessionId: z.string().trim().min(1).max(256).optional() }).strict();
export function parseActionTaskTarget(input: { taskId?: string; remoteSessionId?: string }) {
  if (input.taskId === undefined && input.remoteSessionId === undefined) return undefined;
  const parsed = actionTaskSchema.safeParse({ taskId: input.taskId, remoteSessionId: input.remoteSessionId });
  if (!parsed.success) throw new EnvironmentRequestError("A valid task and remote session attribution is required.");
  return parsed.data;
}

/** Starts one action of a trusted definition in the project folder, with the environment of an action run. */
export function createActionStarter(deps: {
  runner: EnvironmentProcessRunner;
  logRun(run: EnvironmentRunSnapshot): EnvironmentRunSnapshot;
  secrets: Parameters<typeof buildRunEnv>[0]["secrets"];
  baseEnv: Parameters<typeof buildRunEnv>[0]["baseEnv"];
}) {
  return async (project: LocalProject, definition: ProjectEnvironmentDefinition, action: ProjectEnvironmentAction, task?: { taskId: string; remoteSessionId?: string }, settleLaunch = false, restartRunId?: string): Promise<EnvironmentRunSnapshot> => {
    const env = await buildRunEnv({ kind: "action", projectRoot: project.root, definition, secrets: deps.secrets, baseEnv: deps.baseEnv });
    const actionOwner = task ? deps.runner.captureActionOwner({ ...project, ...task }) : undefined;
    if (action.stopOnSettle && task && !actionOwner) throw new EnvironmentRequestError("An active runtime turn is required for this action.");
    if (action.stopOnSettle && !task && !settleLaunch) throw new EnvironmentRequestError("Choose an active task before starting this action.");
    if (restartRunId !== undefined) {
      if (typeof restartRunId !== "string" || !restartRunId.trim() || restartRunId.length > 256) {
        throw new EnvironmentRequestError("A valid action run is required for Restart.");
      }
      const previous = deps.runner.get(restartRunId);
      const ownerKey = (owner: NonNullable<typeof actionOwner>) =>
        JSON.stringify([owner.workspaceIdentity?.trim() || owner.workspacePath, owner.remoteSessionId ?? null, owner.taskId]);
      if (!previous || previous.kind !== "action" || previous.targetId !== action.id || previous.workspaceKey !== project.workspaceKey ||
        (previous.actionOwner && (!actionOwner || ownerKey(previous.actionOwner) !== ownerKey(actionOwner)))) {
        throw new EnvironmentRequestError("Restart must target this action's owning task and workspace.");
      }
      // All admission checks precede cancellation. The runner owns termination and retained output.
      if (previous.status === "running") {
        deps.runner.cancel(restartRunId);
        const ended = await deps.runner.waitForExit(restartRunId, 15_000);
        if (!ended || ended.status === "running") throw new EnvironmentRequestError("The previous action has not stopped.");
      }
      if (actionOwner) {
        const current = deps.runner.captureActionOwner(actionOwner);
        if (!current || current.turnId !== actionOwner.turnId || current.turnSequence !== actionOwner.turnSequence) {
          throw new EnvironmentRequestError("The task changed while restarting this action.");
        }
      }
    }
    return deps.logRun(
      deps.runner.start({
        kind: "action",
        targetId: action.id,
        name: action.name,
        command: action.command,
        cwd: project.root,
        workspaceKey: project.workspaceKey,
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        env,
        ...(actionOwner ? { actionOwner, stopOnSettle: action.stopOnSettle === true } : {}),
      }),
    );
  };
}
