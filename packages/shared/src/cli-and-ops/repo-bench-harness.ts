// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet bench repo` personal-repo golden-task shootout manifest, isolated runner interface,
// and side-by-side comparison report generator (`#3409`, specs/council-cpu-cli-proof-and-owner-preflight.md).
import { createHash } from "node:crypto";
import { z } from "zod";

export const repoBenchTaskSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(240),
    baseCommit: z.string().trim().min(4).max(64).optional(),
    prompt: z.string().trim().min(1).max(16_384),
    setupCheck: z.string().trim().min(1).max(1024).optional(),
    verifyCommand: z.string().trim().min(1).max(2048),
    assertionPatterns: z.array(z.string().min(1).max(512)).max(32).default([]),
    timeoutMs: z.number().int().min(100).max(3_600_000).default(120_000),
    weight: z.number().positive().max(100).default(1),
  })
  .strict();

export type RepoBenchTask = z.infer<typeof repoBenchTaskSchema>;

export const repoBenchManifestSchema = z
  .object({
    version: z.literal(1),
    repoName: z.string().trim().min(1).max(200),
    baseRef: z.string().trim().min(1).max(128).default("HEAD"),
    tasks: z.array(repoBenchTaskSchema).min(1).max(100),
  })
  .strict();

export type RepoBenchManifest = z.infer<typeof repoBenchManifestSchema>;

export interface RepoBenchCandidateModel {
  readonly modelId: string;
  readonly displayName?: string;
  readonly profile?: "fast" | "strict";
}

export interface RepoBenchWorktreeHandle {
  readonly worktreeId: string;
  readonly worktreePath: string;
}

export interface RepoBenchModelTurnResult {
  readonly turns: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly toolFailures: number;
  readonly latencyMs: number;
  readonly patchApplied: boolean;
}

export interface RepoBenchVerificationResult {
  readonly passed: boolean;
  readonly exitCode: number;
  readonly outputExcerpt?: string;
  readonly latencyMs: number;
}

export interface RepoBenchExecutor {
  readonly prepareWorktree: (task: RepoBenchTask, model: RepoBenchCandidateModel) => Promise<RepoBenchWorktreeHandle>;
  readonly runSetupCheck?: (worktree: RepoBenchWorktreeHandle, setupCheck: string, timeoutMs: number) => Promise<boolean>;
  readonly runModel: (
    worktree: RepoBenchWorktreeHandle,
    task: RepoBenchTask,
    model: RepoBenchCandidateModel,
  ) => Promise<RepoBenchModelTurnResult>;
  readonly verifyTask: (
    worktree: RepoBenchWorktreeHandle,
    task: RepoBenchTask,
  ) => Promise<RepoBenchVerificationResult>;
  readonly cleanupWorktree: (worktree: RepoBenchWorktreeHandle) => Promise<void>;
}

export interface RepoBenchTaskOutcome {
  readonly taskId: string;
  readonly modelId: string;
  readonly weight: number;
  readonly passed: boolean;
  readonly setupPassed: boolean;
  readonly turns: number;
  readonly totalTokens: number;
  readonly toolFailures: number;
  readonly latencyMs: number;
  readonly error?: string;
}

export interface RepoBenchModelSummary {
  readonly modelId: string;
  readonly displayName: string;
  readonly tasksAttempted: number;
  readonly tasksPassed: number;
  readonly passRate: number;
  readonly weightedPassRate: number;
  readonly medianLatencyMs: number;
  readonly totalTokens: number;
  readonly tokensPerSolve: number | null;
  readonly totalTurns: number;
  readonly totalToolFailures: number;
}

export interface RepoBenchReport {
  readonly schemaVersion: "repo_bench_report_v1";
  readonly repoName: string;
  readonly manifestSha256: string;
  readonly taskCount: number;
  readonly winnerModelId: string | null;
  readonly models: readonly RepoBenchModelSummary[];
  readonly outcomes: readonly RepoBenchTaskOutcome[];
}

export function validateRepoBenchManifest(raw: unknown): RepoBenchManifest {
  const manifest = repoBenchManifestSchema.parse(raw);
  const seenIds = new Set<string>();
  for (const task of manifest.tasks) {
    if (seenIds.has(task.id)) {
      throw new Error(`Duplicate task id '${task.id}' in RepoBenchManifest.`);
    }
    seenIds.add(task.id);
  }
  return manifest;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function summarizeModel(
  model: RepoBenchCandidateModel,
  outcomes: readonly RepoBenchTaskOutcome[],
): RepoBenchModelSummary {
  const mine = outcomes.filter((item) => item.modelId === model.modelId);
  const passed = mine.filter((item) => item.passed);
  const totalWeight = mine.reduce((acc, item) => acc + item.weight, 0);
  const passedWeight = passed.reduce((acc, item) => acc + item.weight, 0);
  const totalTokens = mine.reduce((acc, item) => acc + item.totalTokens, 0);
  return {
    modelId: model.modelId,
    displayName: model.displayName ?? model.modelId,
    tasksAttempted: mine.length,
    tasksPassed: passed.length,
    passRate: mine.length > 0 ? Number((passed.length / mine.length).toFixed(4)) : 0,
    weightedPassRate: totalWeight > 0 ? Number((passedWeight / totalWeight).toFixed(4)) : 0,
    medianLatencyMs: Number(median(mine.map((item) => item.latencyMs)).toFixed(2)),
    totalTokens,
    tokensPerSolve: passed.length > 0 ? Number((totalTokens / passed.length).toFixed(1)) : null,
    totalTurns: mine.reduce((acc, item) => acc + item.turns, 0),
    totalToolFailures: mine.reduce((acc, item) => acc + item.toolFailures, 0),
  };
}

function pickWinner(summaries: readonly RepoBenchModelSummary[]): string | null {
  if (summaries.length === 0) return null;
  const ranked = [...summaries].sort((a, b) => {
    if (b.weightedPassRate !== a.weightedPassRate) return b.weightedPassRate - a.weightedPassRate;
    const aTok = a.tokensPerSolve ?? Number.POSITIVE_INFINITY;
    const bTok = b.tokensPerSolve ?? Number.POSITIVE_INFINITY;
    if (aTok !== bTok) return aTok - bTok;
    if (a.medianLatencyMs !== b.medianLatencyMs) return a.medianLatencyMs - b.medianLatencyMs;
    return a.modelId.localeCompare(b.modelId);
  });
  return ranked[0]!.modelId;
}

/** Applies the benchmark-owned output assertions to the verifier's visible excerpt. */
export function repoBenchAssertionsPass(task: RepoBenchTask, excerpt = ""): boolean {
  return task.assertionPatterns.every((pattern) => new RegExp(pattern, "u").test(excerpt));
}

/**
 * Executes a validated golden-task manifest across candidate models in isolated worktrees and
 * produces a deterministic side-by-side comparison report.
 */
export async function runRepoBenchShootout(params: {
  readonly manifest: unknown;
  readonly candidates: readonly RepoBenchCandidateModel[];
  readonly executor: RepoBenchExecutor;
}): Promise<RepoBenchReport> {
  const manifest = validateRepoBenchManifest(params.manifest);
  if (params.candidates.length === 0) {
    throw new Error("At least one candidate model is required for repo bench shootout.");
  }
  const seenModels = new Set<string>();
  for (const candidate of params.candidates) {
    if (seenModels.has(candidate.modelId)) {
      throw new Error(`Duplicate candidate modelId '${candidate.modelId}'.`);
    }
    seenModels.add(candidate.modelId);
  }

  const manifestSha256 = createHash("sha256").update(JSON.stringify(manifest), "utf8").digest("hex");
  const outcomes: RepoBenchTaskOutcome[] = [];

  for (const model of params.candidates) {
    for (const task of manifest.tasks) {
      let worktree: RepoBenchWorktreeHandle | null = null;
      try {
        worktree = await params.executor.prepareWorktree(task, model);
        let setupPassed = true;
        if (task.setupCheck && params.executor.runSetupCheck) {
          setupPassed = await params.executor.runSetupCheck(worktree, task.setupCheck, task.timeoutMs);
        }
        if (!setupPassed) {
          outcomes.push({
            taskId: task.id,
            modelId: model.modelId,
            weight: task.weight,
            passed: false,
            setupPassed: false,
            turns: 0,
            totalTokens: 0,
            toolFailures: 0,
            latencyMs: 0,
            error: "Task setupCheck failed.",
          });
          continue;
        }
        const turnResult = await params.executor.runModel(worktree, task, model);
        const verifyResult = await params.executor.verifyTask(worktree, task);
        const assertionsOk = repoBenchAssertionsPass(task, verifyResult.outputExcerpt);
        outcomes.push({
          taskId: task.id,
          modelId: model.modelId,
          weight: task.weight,
          passed: turnResult.patchApplied && verifyResult.passed && assertionsOk,
          setupPassed: true,
          turns: turnResult.turns,
          totalTokens: turnResult.inputTokens + turnResult.outputTokens,
          toolFailures: turnResult.toolFailures,
          latencyMs: turnResult.latencyMs + verifyResult.latencyMs,
        });
      } catch (error) {
        outcomes.push({
          taskId: task.id,
          modelId: model.modelId,
          weight: task.weight,
          passed: false,
          setupPassed: false,
          turns: 0,
          totalTokens: 0,
          toolFailures: 1,
          latencyMs: 0,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (worktree) {
          await params.executor.cleanupWorktree(worktree);
        }
      }
    }
  }

  const models = params.candidates.map((candidate) => summarizeModel(candidate, outcomes));
  const winnerModelId = pickWinner(models);
  return {
    schemaVersion: "repo_bench_report_v1",
    repoName: manifest.repoName,
    manifestSha256,
    taskCount: manifest.tasks.length,
    winnerModelId,
    models,
    outcomes,
  };
}

/** Renders a deterministic Markdown comparison table and JSON summary header from a `RepoBenchReport`. */
export function formatRepoBenchMarkdown(report: RepoBenchReport): string {
  const lines = [
    `# Repo Bench Shootout: ${report.repoName}`,
    "",
    `Tasks: ${report.taskCount} | Winner: ${report.winnerModelId ?? "none"} | Manifest SHA-256: \`${report.manifestSha256.slice(0, 12)}\``,
    "",
    "| Model | Pass Rate | Weighted | Median Latency (ms) | Tokens/Solve | Turns | Tool Failures |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const m of report.models) {
    const passPct = `${(m.passRate * 100).toFixed(1)}% (${m.tasksPassed}/${m.tasksAttempted})`;
    const weightedPct = `${(m.weightedPassRate * 100).toFixed(1)}%`;
    const tokSolve = m.tokensPerSolve === null ? "n/a" : String(m.tokensPerSolve);
    lines.push(
      `| ${m.displayName} | ${passPct} | ${weightedPct} | ${m.medianLatencyMs.toFixed(1)} | ${tokSolve} | ${m.totalTurns} | ${m.totalToolFailures} |`,
    );
  }
  return lines.join("\n");
}
