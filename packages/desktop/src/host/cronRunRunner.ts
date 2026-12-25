// Scheduled automation runs on a user-owned runner (specs/runner-scheduled-automations-row1361.md).
// The Local Host owns the runner side of a run: it admits the run once (the run row records the
// runner identity before anything is sent), starts one runner task over SSH, records that task as
// the run's owner, follows it, and records the outcome. A duplicate dispatch, a stale claim, a
// changed environment or a cancelled run receives no command; a restart follows the recorded task
// and never starts another. Electron-free: the repository and the runner host are injected.
import type { AutomationExecutionTarget } from "@orvlet/shared/automation-runner-target";
import type { OrvletAutomationRun, OrvletAutomationRunOutcome } from "@orvlet/shared/automation-types";
import { findRunnerEnvironment, runnerEnvironmentPaths, runnerIdentity } from "@orvlet/shared/node/runner-environments";
import {
  cancelRunnerTask,
  findRunnerTask,
  readRunnerTask,
  startRunnerTask,
  type RunnerTaskHost,
  type RunnerTaskRecord,
} from "@orvlet/shared/node/runner-tasks";

export const RUNNER_RUN_POLL_MS = 5_000;
export const RUNNER_RUN_CANCELLED = "Cancelled on this Mac.";
export const RUNNER_RUN_INTERRUPTED = "The Host stopped while starting this run on the runner; it was not started again.";

export interface RunnerCronRunRepo {
  getRun(runId: string): Promise<OrvletAutomationRun | null>;
  admitRunnerRun(runId: string, runnerIdentity: string): Promise<boolean>;
  recordRunnerTask(runId: string, runnerTaskId: string): Promise<void>;
  markRunOutcome(runId: string, outcome: OrvletAutomationRunOutcome, error?: string): Promise<void>;
  listRunningRunnerRuns(): Promise<OrvletAutomationRun[]>;
  get(automationId: string): Promise<{ executionTarget?: AutomationExecutionTarget | "unreadable" } | null>;
}

export interface RunnerCronRunDeps {
  repo: RunnerCronRunRepo;
  /** The Host environment: HOME locates the runner environments and the runner task records. */
  runnerHost: RunnerTaskHost;
  now?: () => number;
  pollMs?: number;
  logger: { info(message: string): void; warn(message: string, error?: unknown): void };
  /** Keeps the Mac awake while a run is followed (specs/scheduled-tasks.md). */
  onActivity?: (runId: string, active: boolean) => void;
}

export interface RunnerCronRunRequest {
  runId: string;
  automationId: string;
  prompt: string;
  workspacePath: string;
  target: AutomationExecutionTarget;
}

export class RunnerCronRunError extends Error {}

export function createRunnerCronRuns(deps: RunnerCronRunDeps) {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? RUNNER_RUN_POLL_MS;
  const followers = new Map<string, { stop(): void }>();
  let disposed = false;

  const settle = async (runId: string, outcome: OrvletAutomationRunOutcome, error?: string) => {
    await deps.repo.markRunOutcome(runId, outcome, error);
    deps.logger.info(`runner automation run settled runId=${runId} outcome=${outcome}`);
  };

  /** Follows the recorded runner task until it ends, is cancelled or exceeds the run's limit. */
  const follow = (runId: string, record: RunnerTaskRecord, maxMinutes: number, startedAt: number) => {
    if (followers.has(runId) || disposed) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      followers.delete(runId);
      deps.onActivity?.(runId, false);
    };
    followers.set(runId, { stop });
    deps.onActivity?.(runId, true);
    const tick = async () => {
      if (stopped) return;
      try {
        const run = await deps.repo.getRun(runId);
        if (!run || run.outcome !== "running") return stop();
        if (run.cancelRequestedAt !== undefined) {
          await cancelRunnerTask(deps.runnerHost, record).catch((error: unknown) => deps.logger.warn(`runner cancel failed runId=${runId}`, error));
          await settle(runId, "stopped", RUNNER_RUN_CANCELLED);
          return stop();
        }
        if (now() - startedAt > maxMinutes * 60_000) {
          await cancelRunnerTask(deps.runnerHost, record).catch((error: unknown) => deps.logger.warn(`runner cancel failed runId=${runId}`, error));
          await settle(runId, "failed", `The run exceeded its time limit of ${maxMinutes} minutes.`);
          return stop();
        }
        const view = await readRunnerTask(deps.runnerHost, record);
        if (view.note) {
          // The environment was removed or now names another runner: never follow on another host.
          await settle(runId, "failed", `The run's runner cannot be read: ${view.note}.`);
          return stop();
        }
        const live = view.detail?.live;
        if (live?.state === "finished") {
          await settle(runId, live.exitCode === 0 ? "succeeded" : "failed", live.exitCode === 0 ? undefined : `The runner task ended with exit code ${live.exitCode ?? "?"}. ${view.detail?.stderrTail.slice(-500) ?? ""}`.trim());
          return stop();
        }
        if (live?.state === "stopped") {
          await settle(runId, "stopped", "The runner task stopped before it finished.");
          return stop();
        }
        if (live?.state === "missing") {
          await settle(runId, "failed", "The runner task is missing on the runner.");
          return stop();
        }
      } catch (error) {
        // The runner may be unreachable for a while; the run keeps its owner and is read again.
        deps.logger.warn(`runner automation run could not be read runId=${runId}`, error);
      }
      if (!stopped) timer = setTimeout(() => void tick(), pollMs);
    };
    timer = setTimeout(() => void tick(), 0);
  };

  return {
    /** Starts the run's runner task once; a run that already has one is only followed. */
    async dispatch(request: RunnerCronRunRequest): Promise<{ taskId: string }> {
      const existing = await deps.repo.getRun(request.runId);
      if (existing?.runnerTaskId) {
        // A duplicate dispatch: the recorded task owns this run; nothing is started.
        if (existing.outcome === "running") {
          follow(request.runId, await findRunnerTask(deps.runnerHost, existing.runnerTaskId), request.target.maxMinutes, existing.updatedAt);
        }
        return { taskId: existing.runnerTaskId };
      }
      const environment = await findRunnerEnvironment(runnerEnvironmentPaths(deps.runnerHost.env).file, request.target.environment).catch((error: unknown) => {
        throw new RunnerCronRunError(error instanceof Error ? error.message : String(error));
      });
      const identity = runnerIdentity(environment);
      if (identity !== request.target.expectedIdentity) {
        const message = `Runner environment ${request.target.environment} now names ${identity}, not ${request.target.expectedIdentity} chosen for this automation; nothing was sent.`;
        await settle(request.runId, "failed", message);
        throw new RunnerCronRunError(message);
      }
      if (!(await deps.repo.admitRunnerRun(request.runId, identity))) {
        throw new RunnerCronRunError("This run is no longer waiting to start; nothing was sent to the runner.");
      }
      let started;
      try {
        started = await startRunnerTask(deps.runnerHost, {
          environment: request.target.environment,
          expectedIdentity: request.target.expectedIdentity,
          cwd: request.workspacePath,
          instruction: request.prompt,
          mode: request.target.mode,
          history: false,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await settle(request.runId, "failed", message);
        throw new RunnerCronRunError(message);
      }
      await deps.repo.recordRunnerTask(request.runId, started.record.id);
      deps.logger.info(`runner automation run started runId=${request.runId} task=${started.record.id}`);
      follow(request.runId, started.record, request.target.maxMinutes, now());
      return { taskId: started.record.id };
    },

    /**
     * After a Host restart: follows every recorded runner task again from its current state; a run
     * interrupted before its task was recorded is failed, never started again.
     */
    async reconcile(): Promise<{ followed: string[]; interrupted: string[] }> {
      const followed: string[] = [];
      const interrupted: string[] = [];
      for (const run of await deps.repo.listRunningRunnerRuns()) {
        if (!run.runnerTaskId) {
          await settle(run.runId, "failed", RUNNER_RUN_INTERRUPTED);
          interrupted.push(run.runId);
          continue;
        }
        const automation = await deps.repo.get(run.automationId);
        const target = automation?.executionTarget;
        const maxMinutes = target && target !== "unreadable" ? target.maxMinutes : 30;
        try {
          follow(run.runId, await findRunnerTask(deps.runnerHost, run.runnerTaskId), maxMinutes, run.createdAt);
          followed.push(run.runId);
        } catch (error) {
          await settle(run.runId, "failed", `The run's runner task record could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { followed, interrupted };
    },

    isFollowing(runId: string): boolean {
      return followers.has(runId);
    },

    /** The Host is exiting: stop following without changing any record (a restart follows again). */
    dispose(): void {
      disposed = true;
      for (const follower of followers.values()) follower.stop();
    },
  };
}
