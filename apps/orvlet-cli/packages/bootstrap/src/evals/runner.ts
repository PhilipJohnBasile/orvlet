// Evaluation runner (specs/evaluations.md, "Running"). Plans lanes, runs every case × model in a
// fresh worktree, checks the assertions and always removes the worktree.
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  EVALUATION_DEFAULT_TIMEOUT_SECONDS,
  type EvaluationCaseEntry,
  type EvaluationJsonLine,
  type EvaluationResult,
} from "@orvlet/shared/evaluations";
import type { PromptProfile } from "@orvlet/contracts";
import { runAgentForCase, type AgentCommand, type AgentRunOutcome } from "./agent-run.js";
import { runAssertion } from "./assertions.js";
import {
  createEvaluationWorktree,
  removeEvaluationWorktree,
  resolveFixtureCommit,
} from "./git.js";

export interface EvaluationModel {
  /** `<provider>/<model>`. */
  id: string;
  /** Served from this Mac or the local network. */
  local: boolean;
  /** Effective model prompt profile, resolved from the Provider Registry. */
  promptProfile?: PromptProfile;
}

/**
 * Lanes run concurrently; the work inside a lane runs one at a time. Local models always share one
 * lane; with `parallel`, each cloud model gets its own, otherwise everything is one lane.
 */
export function planEvaluationLanes(models: readonly EvaluationModel[], parallel: boolean): EvaluationModel[][] {
  if (!parallel) return models.length > 0 ? [[...models]] : [];
  const local = models.filter((model) => model.local);
  const cloud = models.filter((model) => !model.local);
  return [...(local.length > 0 ? [local] : []), ...cloud.map((model) => [model])];
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 80) || "x";
}

export interface RunEvaluationOptions {
  projectRoot: string;
  cases: readonly EvaluationCaseEntry[];
  models: readonly EvaluationModel[];
  parallel: boolean;
  /** Builds the headless agent command for one case × model in `cwd`. */
  buildAgentCommand: (input: {
    evaluationCase: EvaluationCaseEntry;
    model: EvaluationModel;
    cwd: string;
  }) => AgentCommand;
  /** Optional, evaluation-only worktree preparation before the agent starts. */
  prepareWorktree?: (input: {
    evaluationCase: EvaluationCaseEntry;
    model: EvaluationModel;
    cwd: string;
  }) => Promise<void>;
  /** Where the result transcripts go (`<cli storage>`). */
  storageRoot: string;
  /** Where evaluation worktrees go. Defaults to storageRoot for direct runner callers. */
  worktreeRoot?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onLine?: (line: EvaluationJsonLine) => void;
  now?: () => number;
  runId?: string;
}

export interface EvaluationRunOutcome {
  runId: string;
  results: EvaluationResult[];
  cancelled: boolean;
}

function statusOf(outcome: AgentRunOutcome, assertionsPassed: boolean): EvaluationResult["status"] {
  if (outcome.cancelled) return "cancelled";
  if (outcome.timedOut) return "timeout";
  if (!outcome.finished || outcome.exitCode !== 0) return "error";
  return assertionsPassed ? "passed" : "failed";
}

function agentError(outcome: AgentRunOutcome): string | undefined {
  if (outcome.cancelled) return "The run was cancelled.";
  if (outcome.timedOut) return undefined;
  if (outcome.exitCode !== 0 || !outcome.finished) {
    if (outcome.lastError) return outcome.lastError;
    const text = outcome.stderrTail.trim().split("\n").slice(-5).join("\n");
    return text || `The agent exited with code ${outcome.exitCode ?? "none"}.`;
  }
  return undefined;
}

export async function runEvaluation(options: RunEvaluationOptions): Promise<EvaluationRunOutcome> {
  const now = options.now ?? Date.now;
  const runId = options.runId ?? `eval_${now().toString(36)}_${randomUUID().slice(0, 8)}`;
  const env = options.env ?? process.env;
  const results: EvaluationResult[] = [];
  options.onLine?.({
    type: "run-started",
    runId,
    startedAt: now(),
    cases: options.cases.map((entry) => entry.name),
    models: options.models.map((model) => model.id),
    parallel: options.parallel,
  });

  // A fixture is resolved once per run, so every model sees the same commit.
  const fixtures = new Map<string, { commit: string } | { error: string }>();
  for (const entry of options.cases) {
    const ref = entry.fixture ?? "HEAD";
    if (!fixtures.has(ref)) fixtures.set(ref, await resolveFixtureCommit(options.projectRoot, ref));
  }

  let sequence = 0;
  const runOne = async (entry: EvaluationCaseEntry, model: EvaluationModel): Promise<EvaluationResult> => {
    const index = ++sequence;
    const base = {
      caseName: entry.name,
      caseFile: entry.file,
      model: model.id,
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      costUsd: null,
      sessionId: null,
      transcriptPath: null,
      assertions: [],
    } satisfies Omit<EvaluationResult, "status" | "durationMs">;
    const startedAt = now();
    if (options.signal?.aborted) {
      return { ...base, status: "cancelled", durationMs: 0, error: "The run was cancelled." };
    }
    const fixture = fixtures.get(entry.fixture ?? "HEAD");
    if (!fixture || "error" in fixture) {
      return { ...base, status: "error", durationMs: 0, error: fixture?.error ?? "Unknown fixture." };
    }
    const worktree = join(options.worktreeRoot ?? options.storageRoot, "eval-worktrees", runId, String(index));
    const transcriptPath = join(
      options.storageRoot,
      "evals",
      "transcripts",
      runId,
      `${slug(entry.name)}--${slug(model.id)}.jsonl`,
    );
    options.onLine?.({ type: "case-started", caseName: entry.name, model: model.id });
    let result: EvaluationResult;
    let cleanupProblem: string | null = null;
    try {
      await createEvaluationWorktree(options.projectRoot, worktree, fixture.commit);
      await options.prepareWorktree?.({ evaluationCase: entry, model, cwd: worktree });
      const outcome = await runAgentForCase({
        command: options.buildAgentCommand({ evaluationCase: entry, model, cwd: worktree }),
        cwd: worktree,
        transcriptPath,
        timeoutMs: (entry.timeout ?? EVALUATION_DEFAULT_TIMEOUT_SECONDS) * 1000,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      // Assertions run one after another in file order: a later check may depend on an earlier
      // one (a build before a test), and commands must not race in the same worktree.
      const checks: Awaited<ReturnType<typeof runAssertion>>[] = [];
      if (outcome.finished && !outcome.timedOut && !outcome.cancelled && outcome.exitCode === 0) {
        for (const assertion of entry.assertions) {
          checks.push(
            await runAssertion({
              assertion,
              worktree,
              projectRoot: options.projectRoot,
              fixtureCommit: fixture.commit,
              env,
              ...(options.signal ? { signal: options.signal } : {}),
            }),
          );
        }
      }
      const error = agentError(outcome);
      result = {
        ...base,
        status: statusOf(outcome, checks.length > 0 && checks.every((check) => check.passed)),
        durationMs: Math.max(0, now() - startedAt),
        inputTokens: outcome.inputTokens,
        outputTokens: outcome.outputTokens,
        totalTokens: outcome.totalTokens,
        costUsd: outcome.costUsd,
        sessionId: outcome.sessionId,
        transcriptPath,
        assertions: checks,
        ...(outcome.timedOut
          ? { error: `The agent did not finish within ${entry.timeout ?? EVALUATION_DEFAULT_TIMEOUT_SECONDS} s.` }
          : error
            ? { error }
            : {}),
      };
    } catch (error) {
      result = {
        ...base,
        status: options.signal?.aborted ? "cancelled" : "error",
        durationMs: Math.max(0, now() - startedAt),
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      cleanupProblem = await removeEvaluationWorktree(options.projectRoot, worktree);
    }
    if (cleanupProblem && !result.error) result = { ...result, error: cleanupProblem };
    return result;
  };

  const models = new Map(options.models.map((model) => [model.id, model]));
  const lanes = planEvaluationLanes([...models.values()], options.parallel);
  await Promise.all(
    lanes.map(async (lane) => {
      for (const model of lane) {
        for (const entry of options.cases) {
          const result = await runOne(entry, model);
          results.push(result);
          options.onLine?.({ type: "result", result });
        }
      }
    }),
  );
  // Every worktree of the run is gone; remove the run's (now empty) folder too.
  await rm(join(options.worktreeRoot ?? options.storageRoot, "eval-worktrees", runId), { recursive: true, force: true }).catch(
    () => undefined,
  );
  const cancelled = options.signal?.aborted === true;
  options.onLine?.({
    type: "run-finished",
    runId,
    finishedAt: now(),
    passed: results.filter((result) => result.status === "passed").length,
    total: results.length,
    cancelled,
  });
  return { runId, results, cancelled };
}
