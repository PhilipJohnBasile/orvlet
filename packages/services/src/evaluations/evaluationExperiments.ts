// Prompt experiments started from Settings → Evaluations (specs/trace-evaluation-experiments.md,
// "Settings → Evaluations → Prompt experiments"). The engine is `orvlet eval --experiment --json`;
// this module lists the project's experiment files and reports, starts one experiment per project
// as its own process group, reads its validated JSON lines and cancels it on request or disposal.
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseEvaluationExperiment } from "@orvlet/shared/evaluation-experiments";
import {
  EXPERIMENT_FILE_FOLDERS,
  EXPERIMENT_REPORT_FOLDER,
  isExperimentFilePath,
  parseExperimentJsonLine,
  type EvaluationExperimentConditionCounts,
  type EvaluationExperimentFile,
  type EvaluationExperimentListing,
  type EvaluationExperimentReportSummary,
  type EvaluationExperimentRunState,
} from "@orvlet/shared/evaluation-experiment-protocol";
import { describeExperimentVerdict, type ExperimentVerdict } from "@orvlet/shared/evaluation-experiment-verdict";
import type { EvaluationWorkspaceRef } from "@orvlet/shared/evaluations";
import { createServiceLogger } from "#src/logger/serviceLogger.js";

const logger = createServiceLogger("evaluation-experiments");
const CANCEL_KILL_AFTER_MS = 10_000;
const STDERR_TAIL_CHARS = 4_000;
const MAX_FILES = 100;
const MAX_REPORTS = 50;

interface ActiveExperiment {
  state: EvaluationExperimentRunState;
  workspaceKey: string;
  child: ChildProcess;
  cancelRequested: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  suspended: boolean;
}

export interface ExperimentMethodsDeps {
  localWorkspace: (ref: EvaluationWorkspaceRef) => { path: string; key: string };
  spawnCli: (workspacePath: string, evalArgs: readonly string[]) => Promise<ChildProcess>;
  signalGroup: (child: ChildProcess, signal: NodeJS.Signals) => boolean;
  isPowerPaused: () => boolean;
  requestError: (message: string) => Error;
  now: () => number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function listJson(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function readExperimentFile(projectRoot: string, file: string): Promise<EvaluationExperimentFile> {
  const empty = { file, name: null, heldOut: 0, models: [], conditions: null };
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(projectRoot, file), "utf8"));
  } catch (error) {
    return { ...empty, problem: `Not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  const parsed = parseEvaluationExperiment(value);
  if ("error" in parsed) return { ...empty, problem: parsed.error.split("\n")[0] ?? "Invalid experiment." };
  const experiment = parsed.experiment;
  return {
    file,
    name: experiment.name,
    heldOut: experiment.heldOut.length,
    models: experiment.models.map((model) => model.id),
    conditions: { baseline: experiment.baseline.id, candidate: experiment.candidate.id },
    problem: null,
  };
}

const counts = (value: unknown): EvaluationExperimentConditionCounts => {
  const record = isRecord(value) ? value : {};
  const number = (key: string) => (typeof record[key] === "number" ? (record[key] as number) : 0);
  return {
    trajectories: number("trajectories"),
    successesWithinBudget: number("successesWithinBudget"),
    falseCompletionClaims: number("falseCompletionClaims"),
    invalid: number("invalid"),
    pricedCostUsd: typeof record.pricedCostUsd === "number" ? record.pricedCostUsd : null,
  };
};

async function readReportSummary(path: string): Promise<EvaluationExperimentReportSummary | null> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(value) || value.format !== "orvlet.trace-experiment" || typeof value.reportSha256 !== "string") return null;
  const summary = isRecord(value.summary) ? value.summary : {};
  const paired = isRecord(value.paired) ? value.paired : {};
  return {
    file: path,
    name: typeof value.name === "string" ? value.name : "",
    createdAt: typeof value.createdAt === "string" ? value.createdAt : "",
    cancelled: value.cancelled === true,
    reportSha256: value.reportSha256,
    excluded: Array.isArray(value.excluded) ? value.excluded.length : 0,
    models: Object.entries(summary).map(([model, conditions]) => ({
      model,
      baseline: counts(isRecord(conditions) ? conditions.baseline : null),
      candidate: counts(isRecord(conditions) ? conditions.candidate : null),
    })),
    verdicts: Object.entries(isRecord(value.verdicts) ? value.verdicts : {}).flatMap(([model, entry]) =>
      isRecord(entry) && typeof entry.verdict === "string" && typeof entry.draws === "number" ? [{ model, text: describeExperimentVerdict(model, entry as unknown as ExperimentVerdict) }] : [],
    ),
    paired: {
      candidateWins: typeof paired.candidateWins === "number" ? paired.candidateWins : 0,
      baselineWins: typeof paired.baselineWins === "number" ? paired.baselineWins : 0,
      ties: typeof paired.ties === "number" ? paired.ties : 0,
    },
  };
}

export function createEvaluationExperimentMethods(deps: ExperimentMethodsDeps) {
  const active = new Map<string, ActiveExperiment>();
  const finished = new Map<string, EvaluationExperimentRunState>();

  const stop = (run: ActiveExperiment) => {
    run.cancelRequested = true;
    if (run.suspended) {
      deps.signalGroup(run.child, "SIGCONT");
      run.suspended = false;
    }
    // SIGTERM lets `orvlet eval` cancel the running agent, remove its worktree and write the
    // cancelled report before exiting.
    deps.signalGroup(run.child, "SIGTERM");
    run.killTimer ??= setTimeout(() => deps.signalGroup(run.child, "SIGKILL"), CANCEL_KILL_AFTER_MS);
    run.killTimer.unref?.();
  };

  const runningFor = (key: string) => [...active.values()].find((run) => run.workspaceKey === key) ?? null;

  const methods = {
    async listExperiments(ref: EvaluationWorkspaceRef): Promise<EvaluationExperimentListing> {
      const workspace = deps.localWorkspace(ref);
      const files: EvaluationExperimentFile[] = [];
      for (const folder of EXPERIMENT_FILE_FOLDERS) {
        for (const name of await listJson(join(workspace.path, folder))) {
          const file = `${folder}/${name}`;
          if (files.length < MAX_FILES && isExperimentFilePath(file)) files.push(await readExperimentFile(workspace.path, file));
        }
      }
      const reportFolder = join(workspace.path, EXPERIMENT_REPORT_FOLDER);
      const reportNames = (await listJson(reportFolder)).filter((name) => !name.endsWith("-graded.json")).reverse().slice(0, MAX_REPORTS);
      const reports: EvaluationExperimentReportSummary[] = [];
      for (const name of reportNames) {
        const summary = await readReportSummary(join(reportFolder, name));
        if (summary) reports.push(summary);
      }
      reports.sort((left, right) => (left.createdAt < right.createdAt ? 1 : -1));
      return { files, reports, running: runningFor(workspace.key)?.state ?? null };
    },

    async startExperiment(params: EvaluationWorkspaceRef & { file: string }): Promise<EvaluationExperimentRunState> {
      const workspace = deps.localWorkspace(params);
      if (!isExperimentFilePath(params.file)) throw deps.requestError("Choose an experiment file from evals/experiments or .orvlet/evals/experiments.");
      if (deps.isPowerPaused()) throw deps.requestError("Evaluations are paused by the Engine power policy. Choose Performance mode to start one.");
      if (runningFor(workspace.key)) throw deps.requestError("An experiment of this project is already running.");
      const checked = await readExperimentFile(workspace.path, params.file);
      if (checked.problem) throw deps.requestError(`The experiment file is invalid: ${checked.problem}`);
      const runId = `xp_${deps.now().toString(36)}_${randomUUID().slice(0, 8)}`;
      await mkdir(join(workspace.path, EXPERIMENT_REPORT_FOLDER), { recursive: true });
      const out = join(workspace.path, EXPERIMENT_REPORT_FOLDER, `${(checked.name ?? "experiment").replace(/[^A-Za-z0-9._-]+/gu, "_")}-${runId}.json`);
      const state: EvaluationExperimentRunState = {
        runId, workspacePath: workspace.path, file: params.file, status: "running", startedAt: deps.now(), finishedAt: null,
        plannedTrajectories: null, finishedTrajectories: 0, verifiedTrajectories: 0, report: null, error: null,
      };
      // Checked again after the await: one experiment per project.
      if (runningFor(workspace.key)) throw deps.requestError("An experiment of this project is already running.");
      const child = await deps.spawnCli(workspace.path, ["--experiment", join(workspace.path, params.file), "--json", "--out", out, "--cwd", workspace.path]);
      const run: ActiveExperiment = { state, workspaceKey: workspace.key, child, cancelRequested: false, suspended: false };
      active.set(runId, run);
      if (deps.isPowerPaused()) run.suspended = deps.signalGroup(child, "SIGSTOP");
      let stderrTail = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS);
      });
      createInterface({ input: child.stdout! }).on("line", (text) => {
        if (!text.trim().startsWith("{")) return;
        const parsed = parseExperimentJsonLine(text);
        if ("error" in parsed) {
          logger.warn(undefined, "Ignored an invalid experiment line", { runId });
          return;
        }
        const line = parsed.line;
        if (line.type === "experiment-started") state.plannedTrajectories = line.plannedTrajectories;
        else if (line.type === "trajectory") {
          state.finishedTrajectories += 1;
          if (line.verifiedSuccess) state.verifiedTrajectories += 1;
        } else if (line.type === "experiment-finished") state.report = line.report;
        else if (line.type === "error") state.error = line.message;
      });
      child.once("close", (code) => {
        if (run.killTimer) clearTimeout(run.killTimer);
        active.delete(runId);
        state.finishedAt = deps.now();
        state.status = run.cancelRequested ? "cancelled" : state.report && (code === 0 || code === 1) ? "finished" : "error";
        if (state.status === "error" && !state.error) {
          state.error = stderrTail.trim().split("\n").slice(-3).join("\n") || `The experiment stopped unexpectedly (exit code ${code ?? "none"}).`;
        }
        finished.set(runId, { ...state });
      });
      child.once("error", (error) => {
        stderrTail = `${stderrTail}${error.message}\n`.slice(-STDERR_TAIL_CHARS);
      });
      return { ...state };
    },

    async getExperimentRun({ runId }: { runId: string }): Promise<EvaluationExperimentRunState | null> {
      const run = active.get(runId);
      return run ? { ...run.state } : (finished.get(runId) ?? null);
    },

    async cancelExperiment({ runId }: { runId: string }): Promise<EvaluationExperimentRunState | null> {
      const run = active.get(runId);
      if (!run) return finished.get(runId) ?? null;
      stop(run);
      return { ...run.state };
    },
  };

  return {
    methods,

    /** Follows the Engine power policy like evaluation runs: paused groups are stopped. */
    applyExperimentPower(paused: boolean) {
      for (const run of active.values()) {
        if (!paused && run.suspended) run.suspended = !deps.signalGroup(run.child, "SIGCONT");
        else if (paused && !run.suspended) run.suspended = deps.signalGroup(run.child, "SIGSTOP");
      }
    },

    disposeExperiments() {
      for (const run of active.values()) stop(run);
    },
  };
}
