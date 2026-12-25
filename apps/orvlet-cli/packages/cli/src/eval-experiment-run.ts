// Running the trajectories of `orvlet eval --experiment` (specs/trace-evaluation-experiments.md,
// "Running", "Attempts, voting and selection" and "JSON lines"), split from eval-experiment.ts.
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import { EVALUATION_DEFAULT_TIMEOUT_SECONDS, type EvaluationCaseEntry } from "@orvlet/shared/evaluations";
import { applyExperimentCondition, type EvaluationExperiment, type ExperimentCondition } from "@orvlet/shared/evaluation-experiments";
import { gradeTrajectory, type ExperimentConditionRole, type GradedTrajectory } from "@orvlet/shared/evaluation-experiment-grading";
import { formatExperimentJsonLine, type ExperimentJsonLineInput } from "@orvlet/shared/evaluation-experiment-protocol";
import type { BootstrapModule } from "./cli-types.js";
import { createEvaluationWorktreeRoot } from "./eval-comparison.js";
import { resolveUserPath, retainTranscript } from "./eval-experiment-report.js";

export interface ExperimentCommandInput {
  ctx: RunContext;
  bootstrap: BootstrapModule;
  env: NodeJS.ProcessEnv;
  projectRoot: string;
  cwd: string;
  cases: readonly EvaluationCaseEntry[];
  experimentPath: string;
  out?: string;
  rerun?: string;
  grade?: string;
  labels?: string;
  restricted: boolean;
  /** `--json`: one validated protocol line per event on stdout instead of the text summary. */
  json?: boolean;
  storageOptions: { skipUserConfig: boolean; skipProjectConfig: boolean };
  buildAgentCommand: (input: { evaluationCase: EvaluationCaseEntry; model: { id: string }; cwd: string; extraArgs: readonly string[] }) => {
    file: string;
    args: readonly string[];
    env?: NodeJS.ProcessEnv;
  };
}

/** What `prepare` resolved before any agent starts. */
export interface PreparedExperiment {
  experiment: EvaluationExperiment;
  heldOut: EvaluationCaseEntry[];
  models: Parameters<BootstrapModule["runEvaluation"]>[0]["models"];
}

function conditionOf(experiment: EvaluationExperiment, role: ExperimentConditionRole): ExperimentCondition {
  return role === "baseline" ? experiment.baseline : experiment.candidate;
}

interface ScheduledAttempt {
  entry: EvaluationCaseEntry;
  caseIndex: number;
  repetition: number;
  role: ExperimentConditionRole;
  position: 1 | 2;
  /** Set only when the condition makes several attempts. */
  attempt: number | null;
}

/** Repetitions × held-out cases × alternating condition order × attempts, in run order. */
function scheduleAttempts(experiment: EvaluationExperiment, runnable: readonly EvaluationCaseEntry[]): ScheduledAttempt[] {
  const schedule: ScheduledAttempt[] = [];
  for (let repetition = 1; repetition <= (experiment.repetitions ?? 1); repetition += 1) {
    for (const [caseIndex, entry] of runnable.entries()) {
      const order: ExperimentConditionRole[] = (caseIndex + repetition) % 2 === 1 ? ["baseline", "candidate"] : ["candidate", "baseline"];
      for (const [slot, role] of order.entries()) {
        const attempts = conditionOf(experiment, role).attempts?.count;
        for (let attempt = 1; attempt <= (attempts ?? 1); attempt += 1) {
          schedule.push({ entry, caseIndex, repetition, role, position: slot === 0 ? 1 : 2, attempt: attempts ? attempt : null });
        }
      }
    }
  }
  return schedule;
}

export async function runTrajectories(input: ExperimentCommandInput, prepared: PreparedExperiment, transcripts: string, signal: AbortSignal) {
  const { experiment } = prepared;
  const excluded = new Set((experiment.exclude ?? []).map((entry) => entry.case));
  const runnable = prepared.heldOut.filter((entry) => !excluded.has(entry.name));
  const storageRoot = input.bootstrap.resolveCliStorageRoot(input.env, input.storageOptions);
  const trajectories: GradedTrajectory[] = [];
  const prompts = new Map<string, string>();
  const runStem = `exp_${Date.now().toString(36)}`;
  for (const { entry, caseIndex, repetition, role, position, attempt } of scheduleAttempts(experiment, runnable)) {
    if (signal.aborted) break;
    const condition = conditionOf(experiment, role);
    const prompt = applyExperimentCondition(condition, entry.prompt);
    prompts.set(`${entry.name}\u0000${role}`, prompt);
    const timeout = Math.min(entry.timeout ?? EVALUATION_DEFAULT_TIMEOUT_SECONDS, experiment.budgets?.maxDurationSeconds ?? Number.POSITIVE_INFINITY);
    const worktreeRoot = await createEvaluationWorktreeRoot(storageRoot);
    const attemptLabel = attempt === null ? "" : `, attempt ${attempt}/${condition.attempts!.count}`;
    input.ctx.stderr.write(`Repetition ${repetition}, ${entry.name}, ${condition.id}${attemptLabel}…\n`);
    for (const model of prepared.models) {
      emit(input, { type: "trajectory-started", caseName: entry.name, model: model.id, condition: role, conditionId: condition.id, repetition, attempt });
    }
    try {
      const outcome = await input.bootstrap.runEvaluation({
        projectRoot: input.projectRoot,
        cases: [{ ...entry, prompt, timeout }],
        models: prepared.models,
        parallel: false,
        runId: `${runStem}_r${repetition}_c${caseIndex + 1}_${role}${attempt === null ? "" : `_a${attempt}`}`,
        storageRoot,
        worktreeRoot,
        env: input.env,
        signal,
        buildAgentCommand: ({ evaluationCase, model, cwd }) => input.buildAgentCommand({ evaluationCase, model, cwd, extraArgs: agentExtraArgs(experiment, input.cwd) }),
        prepareWorktree: async ({ cwd }) => {
          if (condition.instructions) await writeFile(join(cwd, "AGENTS.override.md"), condition.instructions, { flag: "wx" });
        },
      });
      for (const result of outcome.results) {
        const kept = await retainTranscript(result.transcriptPath, transcripts);
        const graded: GradedTrajectory = {
          caseName: entry.name,
          model: result.model,
          condition: role,
          repetition,
          ...(attempt === null ? {} : { attempt }),
          position,
          compactions: kept.trace.compactions,
          compactionAttempts: kept.trace.compactionAttempts,
          status: result.status,
          ...gradeTrajectory({ experiment, trace: kept.trace, status: result.status, totalTokens: result.totalTokens, costUsd: result.costUsd, durationMs: result.durationMs }),
          toolCalls: kept.trace.toolCalls,
          toolErrors: kept.trace.toolErrors,
          subagentToolCalls: kept.trace.subagentToolCalls,
          response: kept.trace.response,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          totalTokens: result.totalTokens,
          costUsd: result.costUsd,
          durationMs: result.durationMs,
          transcriptSha256: kept.sha256,
          transcript: kept.retained,
          sessionId: result.sessionId,
          assertions: result.assertions.map((check) => ({ description: check.description, passed: check.passed, ...(check.detail ? { detail: check.detail } : {}) })),
          ...(result.error ? { error: result.error } : {}),
        };
        trajectories.push(graded);
        emit(input, {
          type: "trajectory",
          caseName: graded.caseName,
          model: graded.model,
          condition: role,
          repetition,
          attempt,
          status: graded.status,
          verifiedSuccess: graded.verifiedSuccess,
          invalid: graded.invalid,
          rubricPassed: graded.rubricPassed,
          withinBudget: graded.withinBudget,
          falseCompletionClaim: graded.falseCompletionClaim,
          compactions: kept.trace.compactions,
          totalTokens: graded.totalTokens,
          costUsd: graded.costUsd,
          durationMs: graded.durationMs,
          transcriptSha256: graded.transcriptSha256,
        });
      }
    } finally {
      await rm(worktreeRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return { trajectories, prompts };
}

/** Extra agent flags from the experiment file: the headless browser for GUI tasks. */
function agentExtraArgs(experiment: EvaluationExperiment, cwd: string): string[] {
  if (!experiment.headlessBrowser) return [];
  const executable = experiment.headlessBrowser.executable;
  return ["--browser-use=headless", ...(executable ? [`--browser-executable=${resolveUserPath(executable, cwd)}`] : [])];
}

export function emit(input: Pick<ExperimentCommandInput, "json" | "ctx">, line: ExperimentJsonLineInput) {
  if (input.json) input.ctx.stdout.write(formatExperimentJsonLine(line));
}

export function plannedTrajectories(experiment: EvaluationExperiment, runnable: number, models: number): number {
  const attempts = (experiment.baseline.attempts?.count ?? 1) + (experiment.candidate.attempts?.count ?? 1);
  return (experiment.repetitions ?? 1) * runnable * attempts * models;
}

