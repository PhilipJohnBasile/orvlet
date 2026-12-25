// Local Host implementation of IEvaluationService (specs/evaluations.md). The engine is
// `orvlet eval` (the CLI the Host already starts as the agent); this service owns runs: it starts
// the CLI as its own process group behind the parent-death watchdog, records its `--json` lines in
// the results database, and cancels runs on request or when the Host is disposed.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Emitter } from "@orvlet/rpc";
import { isRemoteWorkspaceIdentity, resolveWorkspaceKey } from "@orvlet/shared";
import type { OrvletEnginePower } from "@orvlet/shared/orvlet-engine";
import {
  evaluationJsonLineSchema,
  type EvaluationCasesResult,
  type EvaluationRunChange,
  type EvaluationWorkspaceRef,
} from "@orvlet/shared/evaluations";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { getAppConfigDir } from "#src/paths.js";
import type { IEvaluationService } from "./evaluation.js";
import { EvaluationResultsRepo } from "./evaluationResultsRepo.js";
import {
  createEvaluationInsights,
  evaluationInsightMethods,
  type EvaluationTextGenerator,
} from "./evaluationInsights.js";

import { removeEvaluationRunWorktrees } from "./evaluationWorktreeCleanup.js";
import { createEvaluationExperimentMethods } from "./evaluationExperiments.js";
import { runToolProtocolBenchmark } from "../eval/toolProtocolBench.js";
export { removeEvaluationRunWorktrees } from "./evaluationWorktreeCleanup.js";

const logger = createServiceLogger("evaluations");
const CANCEL_KILL_AFTER_MS = 10_000;
const LIST_TIMEOUT_MS = 60_000;
const STDERR_TAIL_CHARS = 4_000;

/** The CLI to start: `file args... eval ...` with `env` added to the Host environment. */
export interface EvaluationCliCommand {
  file: string;
  args: readonly string[];
  env?: Record<string, string>;
}

export interface CreateEvaluationServiceOptions {
  resolveCliCommand: (workspacePath: string) => Promise<EvaluationCliCommand>;
  dbPath?: string;
  baseEnv?: NodeJS.ProcessEnv;
  now?: () => number;
  /** Close runs left by a previous Host and remove their worktrees when created (default true). */
  cleanupAtStartup?: boolean;
  /** Judge and proposal model calls through the project's agent; absent: those features refuse. */
  generator?: EvaluationTextGenerator;
  /** Uniform in [0, 1), for sampling results to score (tests). */
  random?: () => number;
  /** Main-owned native policy snapshots; absence means no observed power pause. */
  subscribePowerPolicy?: (listener: (policy: OrvletEnginePower | undefined) => void) => () => void;
}

interface ActiveRun {
  runId: string;
  workspaceKey: string;
  child: ChildProcess;
  cancelRequested: boolean;
  finished: boolean;
  /** A database write failed: the run is recorded as failed and stopped. */
  dbFailed?: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  /** True only after this service stopped the group for native power policy. */
  powerSuspended: boolean;
}

export class EvaluationRequestError extends Error {}

function localWorkspace(ref: EvaluationWorkspaceRef): { path: string; key: string } {
  const identity = ref.workspaceIdentity?.trim();
  // Any identity other than the path (SSH, WSL, containers) names a workspace of another machine.
  if (identity && (identity !== ref.workspacePath || isRemoteWorkspaceIdentity(identity))) {
    throw new EvaluationRequestError("Evaluations run on this Mac only; this project is remote.");
  }
  if (!ref.workspacePath.trim()) throw new EvaluationRequestError("A project folder is required.");
  return { path: ref.workspacePath, key: resolveWorkspaceKey(ref) };
}

function isProcessAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function createEvaluationService(
  options: CreateEvaluationServiceOptions,
): IEvaluationService & { disposeAll(): void } {
  const now = options.now ?? Date.now;
  const repo = new EvaluationResultsRepo(options.dbPath ?? join(getAppConfigDir(), "evaluations.sqlite"));
  const changes = new Emitter<EvaluationRunChange>();
  const active = new Map<string, ActiveRun>();
  let powerPolicyPaused = false;
  /** Runs recorded as running whose CLI is still being started. */
  const pendingStarts = new Set<string>();
  let abandonedChecked = false;

  const cleanupWorktrees = (workspacePath: string, runId: string) => {
    void removeEvaluationRunWorktrees(workspacePath, runId)
      .then((count) => {
        if (count > 0) logger.info(undefined, "Removed evaluation worktrees left by a run", { runId, count });
      })
      .catch((error: unknown) => {
        logger.warn(undefined, "Evaluation worktree cleanup failed", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };

  const ensureAbandonedMarked = () => {
    if (abandonedChecked) return;
    abandonedChecked = true;
    const abandoned = repo.markAbandonedRuns(now(), isProcessAlive);
    if (abandoned.length > 0) {
      logger.info(undefined, "Marked abandoned evaluation runs", { count: abandoned.length });
    }
    for (const run of abandoned) cleanupWorktrees(run.workspacePath, run.runId);
  };

  // At startup, runs a previous Host left running are closed and their worktrees removed. Only an
  // existing results database is opened.
  if (options.cleanupAtStartup !== false) {
    const dbPath = options.dbPath ?? join(getAppConfigDir(), "evaluations.sqlite");
    void access(dbPath)
      .then(() => ensureAbandonedMarked())
      .catch(() => undefined);
  }

  /** Records a database failure without crashing the Host: the run is failed and stopped. */
  const recordSafely = (run: ActiveRun | undefined, runId: string, write: () => void): boolean => {
    try {
      write();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(undefined, "Evaluation results could not be saved", { runId, error: message });
      try {
        repo.finishRun(runId, {
          status: "error",
          finishedAt: now(),
          error: `The results could not be saved: ${message}`,
        });
      } catch {
        // The database is unavailable; the log line above is the record.
      }
      if (run && !run.finished) {
        run.dbFailed = true;
        stopRun(run);
      }
      return false;
    }
  };

  const spawnCli = async (workspacePath: string, evalArgs: readonly string[]) => {
    const command = await options.resolveCliCommand(workspacePath);
    const launch = wrapWithParentDeathWatchdog(command.file, [...command.args, "eval", ...evalArgs], {
      platform: process.platform,
    });
    const child = spawn(launch.file, [...launch.args], {
      cwd: workspacePath,
      env: { ...(options.baseEnv ?? process.env), ...command.env },
      stdio: (launch.wrapped
        ? withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"])
        : ["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    });
    if (launch.wrapped) attachParentDeathWatchdog(child);
    return child;
  };

  /** Runs `orvlet eval <args>` to its end and collects its output (listing, adding a suite). */
  const runCliToEnd = async (workspacePath: string, evalArgs: readonly string[]) => {
    const child = await spawnCli(workspacePath, evalArgs);
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
    });
    const timer = setTimeout(() => signalGroup(child, "SIGKILL"), LIST_TIMEOUT_MS);
    const code = await new Promise<number | null>((resolveExit) => {
      child.once("error", () => resolveExit(null));
      child.once("close", (exitCode) => resolveExit(exitCode));
    });
    clearTimeout(timer);
    return { code, stdout, stderr };
  };

  const signalGroup = (child: ChildProcess, signal: NodeJS.Signals): boolean => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
      return true;
    } catch {
      // Already gone.
      return false;
    }
  };

  async function listCases(ref: EvaluationWorkspaceRef): Promise<EvaluationCasesResult> {
    const workspace = localWorkspace(ref);
    const { code, stdout, stderr } = await runCliToEnd(workspace.path, ["--list", "--json", "--cwd", workspace.path]);
    for (const line of stdout.split("\n")) {
      if (!line.trim().startsWith("{")) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const parsed = evaluationJsonLineSchema.safeParse(value);
      if (parsed.success && parsed.data.type === "cases") {
        return { cases: parsed.data.cases, problems: parsed.data.problems };
      }
    }
    throw new EvaluationRequestError(
      stderr.trim().split("\n").slice(-3).join("\n") || `Listing evaluation cases failed (exit code ${code ?? "none"}).`,
    );
  }

  const insights = createEvaluationInsights({
    repo,
    ...(options.generator ? { generator: options.generator } : {}),
    listCases: async (workspacePath) => (await listCases({ workspacePath })).cases,
    onChange: (workspaceKey, runId) => changes.fire({ workspaceKey, runId }),
    now,
    ...(options.random ? { random: options.random } : {}),
  });



  const resumePowerSuspendedRun = (run: ActiveRun): void => {
    if (!run.powerSuspended) return;
    signalGroup(run.child, "SIGCONT");
    run.powerSuspended = false;
  };
  const applyPowerPolicy = (policy: OrvletEnginePower | undefined): void => {
    powerPolicyPaused = policy?.backgroundPaused === true;
    for (const run of active.values()) {
      if (!powerPolicyPaused && run.powerSuspended) {
        resumePowerSuspendedRun(run);
      } else if (powerPolicyPaused && !run.finished && !run.powerSuspended) {
        run.powerSuspended = signalGroup(run.child, "SIGSTOP");
      }
    }
  };
  const experiments = createEvaluationExperimentMethods({ localWorkspace, spawnCli, signalGroup, now,
    isPowerPaused: () => powerPolicyPaused, requestError: (message) => new EvaluationRequestError(message) });
  const unsubscribePowerPolicy = options.subscribePowerPolicy?.((policy) => {
    applyPowerPolicy(policy);
    experiments.applyExperimentPower(powerPolicyPaused);
  });

  const stopRun = (run: ActiveRun) => {
    run.cancelRequested = true;
    resumePowerSuspendedRun(run);
    // SIGTERM lets `orvlet eval` cancel its case and remove the worktree before exiting.
    signalGroup(run.child, "SIGTERM");
    run.killTimer ??= setTimeout(() => signalGroup(run.child, "SIGKILL"), CANCEL_KILL_AFTER_MS);
    run.killTimer.unref?.();
  };

  return {
    onDidChangeRun: changes.event,

    listCases,

    ...experiments.methods,

    async addSuite(params) {
      const workspace = localWorkspace(params);
      if (!/^[a-z0-9-]{1,40}$/u.test(params.suite)) throw new EvaluationRequestError("Unknown suite.");
      const { code, stdout, stderr } = await runCliToEnd(workspace.path, ["--add-suite", params.suite, "--cwd", workspace.path]);
      if (code !== 0) {
        throw new EvaluationRequestError(stderr.trim().replace(/^Error: /u, "").split("\n").slice(-2).join("\n") || "The suite could not be added.");
      }
      return { path: stdout.trim().split("\n").at(-1) ?? "" };
    },

    ...evaluationInsightMethods(insights, localWorkspace, (message) => new EvaluationRequestError(message)),

    async startRun(params) {
      ensureAbandonedMarked();
      const workspace = localWorkspace(params);
      if (powerPolicyPaused) throw new EvaluationRequestError("Evaluations are paused by the Engine power policy. Choose Performance mode to start one.");
      const cases = [...new Set(params.cases)];
      const models = [...new Set(params.models)];
      if (cases.length === 0) throw new EvaluationRequestError("Choose at least one case.");
      if (models.length === 0) throw new EvaluationRequestError("Choose at least one model.");
      if ([...active.values()].some((run) => run.workspaceKey === workspace.key && !run.finished)) {
        throw new EvaluationRequestError("An evaluation run of this project is already running.");
      }
      const runId = `eval_${now().toString(36)}_${randomUUID().slice(0, 8)}`;
      const startedAt = now();
      // One run per project: checked and recorded atomically before any await, so two requests
      // (or two windows' Hosts) cannot both start one.
      const admitted = repo.insertRunIfProjectIdle(
        {
          runId,
          workspaceKey: workspace.key,
          workspacePath: workspace.path,
          startedAt,
          cases,
          models,
          parallel: params.parallel,
        },
        ({ runId: otherRunId, hostPid }) =>
          hostPid === process.pid
            ? active.has(otherRunId) || pendingStarts.has(otherRunId)
            : hostPid !== null && isProcessAlive(hostPid),
      );
      if (!admitted) {
        throw new EvaluationRequestError("An evaluation run of this project is already running.");
      }
      pendingStarts.add(runId);
      const args = [
        "--json",
        "--run-id",
        runId,
        "--cwd",
        workspace.path,
        ...cases.flatMap((name) => ["--case", name]),
        ...models.flatMap((model) => ["--model", model]),
        ...(params.parallel ? ["--parallel"] : []),
      ];
      let child: ChildProcess;
      try {
        child = await spawnCli(workspace.path, args);
      } catch (error) {
        pendingStarts.delete(runId);
        const message = error instanceof Error ? error.message : String(error);
        recordSafely(undefined, runId, () =>
          repo.finishRun(runId, { status: "error", finishedAt: now(), error: message }),
        );
        changes.fire({ workspaceKey: workspace.key, runId });
        throw new EvaluationRequestError(`Could not start the evaluation: ${message}`);
      }
      pendingStarts.delete(runId);
      const run: ActiveRun = {
        runId,
        workspaceKey: workspace.key,
        child,
        cancelRequested: false,
        finished: false,
        powerSuspended: false,
      };
      active.set(runId, run);
      if (powerPolicyPaused) run.powerSuspended = signalGroup(run.child, "SIGSTOP");
      let stderrTail = "";
      let finishedLine = false;
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
      });
      const lines = createInterface({ input: child.stdout! });
      lines.on("line", (line) => {
        if (!line.trim().startsWith("{")) return;
        let parsed;
        try {
          parsed = evaluationJsonLineSchema.safeParse(JSON.parse(line));
        } catch {
          return;
        }
        if (!parsed.success) {
          logger.warn(undefined, "Ignored an invalid evaluation line", { runId });
          return;
        }
        const data = parsed.data;
        if (run.dbFailed) return;
        if (data.type === "result") {
          recordSafely(run, runId, () => repo.addResult(runId, data.result));
          changes.fire({ workspaceKey: workspace.key, runId });
        } else if (data.type === "run-finished") {
          finishedLine = true;
          recordSafely(run, runId, () =>
            repo.finishRun(runId, {
              status: data.cancelled || run.cancelRequested ? "cancelled" : "finished",
              finishedAt: data.finishedAt,
            }),
          );
          run.finished = true;
          changes.fire({ workspaceKey: workspace.key, runId });
          if (!data.cancelled && !run.cancelRequested && !run.dbFailed) insights.autoScore(workspace, runId);
        }
      });
      child.once("close", (code) => {
        run.finished = true;
        run.powerSuspended = false;
        if (run.killTimer) clearTimeout(run.killTimer);
        active.delete(runId);
        if (!finishedLine && !run.dbFailed) {
          recordSafely(undefined, runId, () =>
            repo.finishRun(runId, {
              status: run.cancelRequested ? "cancelled" : "error",
              finishedAt: now(),
              error: run.cancelRequested
                ? null
                : stderrTail.trim().split("\n").slice(-5).join("\n") ||
                  `The evaluation stopped unexpectedly (exit code ${code ?? "none"}).`,
            }),
          );
        }
        // The CLI removes its worktrees itself; one that crashed or was killed cannot.
        if (!finishedLine) cleanupWorktrees(workspace.path, runId);
        changes.fire({ workspaceKey: workspace.key, runId });
      });
      child.once("error", (error) => {
        stderrTail = `${stderrTail}${error.message}\n`.slice(-STDERR_TAIL_CHARS);
      });
      changes.fire({ workspaceKey: workspace.key, runId });
      return repo.getRun(runId)!;
    },

    async cancelRun({ runId }) { const run = active.get(runId); if (run) stopRun(run); return repo.getRun(runId); },
    async listRuns(ref) { ensureAbandonedMarked(); return repo.listRuns(localWorkspace(ref).key); },
    async getRun({ runId }) { return repo.getRun(runId); },
    runToolProtocolBenchmark: ({ endpoint, model, timeoutMs }) => runToolProtocolBenchmark({ endpoint, model, ...(timeoutMs !== undefined ? { timeoutMs } : {}) }),

    disposeAll() {
      unsubscribePowerPolicy?.();
      insights.disposeAll();
      experiments.disposeExperiments();
      for (const run of active.values()) stopRun(run);
      changes.dispose();
      // The database stays open until the runs report their end; the process exit closes it.
    },
  };
}
