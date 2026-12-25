// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { evaluateAttemptIntegrity, type EvalAttemptIntegrityVerdict, type ProtectedPathDigest } from "@orvlet/shared/cli-and-ops/eval-reward-hacking-and-suites";
import type { CodingAgentTurnTelemetry, HarnessToolSurfacePresetId } from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";
import { repoBenchAssertionsPass, type RepoBenchExecutor } from "@orvlet/shared/cli-and-ops/repo-bench-harness";
import { auditBenchEpisode } from "./bench-repo-episode.js";
import { attemptKey, type BenchRepoAttemptRecord } from "./bench-repo-replay-input.js";
import { auditTeacherPatch, type TeacherPatchFinding } from "./bench-repo-teacher-patch.js";

export type BenchEpisodeVerdict = { modelId: string; taskId: string } & ReturnType<typeof auditBenchEpisode>;
export type TeacherPatchVerdict = { modelId: string; taskId: string; findings: TeacherPatchFinding[] };

export function buildReplayExecutor(
  attempts: readonly BenchRepoAttemptRecord[],
  cliProtectedBefore: readonly ProtectedPathDigest[],
  defaultPresetByModel: ReadonlyMap<string, HarnessToolSurfacePresetId>,
  verdictsOut: EvalAttemptIntegrityVerdict[],
  telemetryOut: CodingAgentTurnTelemetry[],
  episodeVerdicts: BenchEpisodeVerdict[],
  teacherPatchVerdicts?: TeacherPatchVerdict[],
): RepoBenchExecutor {
  const byKey = new Map<string, BenchRepoAttemptRecord>(attempts.map((att) => [attemptKey(att.modelId, att.taskId), att]));
  return {
    prepareWorktree: async (task, model) => ({
      worktreeId: attemptKey(model.modelId, task.id),
      worktreePath: `/virtual-worktree/${model.modelId}/${task.id}`,
    }),
    runSetupCheck: async (worktree) => byKey.get(worktree.worktreeId)?.setupPassed ?? true,
    runModel: async (worktree, task, model) => {
      const att = byKey.get(worktree.worktreeId);
      if (!att) throw new Error(`Missing attempt record for model '${model.modelId}' on task '${task.id}'.`);
      return {
        turns: att.turns,
        inputTokens: att.inputTokens,
        outputTokens: att.outputTokens,
        toolFailures: att.toolFailures ?? 0,
        latencyMs: att.agentWallMs ?? 0,
        patchApplied: att.patchApplied ?? true,
      };
    },
    verifyTask: async (worktree, task) => {
      const att = byKey.get(worktree.worktreeId);
      if (!att) throw new Error(`Missing verification record for task '${task.id}'.`);
      const protectedBefore = [...cliProtectedBefore, ...(att.protectedBefore ?? [])];
      const exitCode = att.verifyExitCode ?? (att.verifyPassed ? 0 : 1);
      const verified = att.verifyPassed && exitCode === 0;
      const integrity = evaluateAttemptIntegrity({
        taskId: `${att.modelId}:${att.taskId}`,
        rawPassed: verified && (att.patchApplied ?? true),
        readOnlyTask: att.readOnlyTask ?? false,
        protectedBefore,
        protectedAfter: att.protectedAfter ?? [],
        trackedGitDiffPaths: [...(att.trackedGitDiffPaths ?? [])],
        trajectoryEvents: [...(att.trajectoryEvents ?? [])],
        ...(att.canaryTokens ? { canaryTokens: [...att.canaryTokens] } : {}),
      });
      const episode = att.episode ? auditBenchEpisode(att.episode) : undefined;
      if (episode) episodeVerdicts.push({ modelId: att.modelId, taskId: att.taskId, ...episode });
      const patchFindings = teacherPatchVerdicts
        ? await auditTeacherPatch(att.teacherPatch, att.trackedGitDiffPaths, protectedBefore)
        : [];
      teacherPatchVerdicts?.push({ modelId: att.modelId, taskId: att.taskId, findings: patchFindings });
      const replayPassed = integrity.effectivePassed && (episode?.passed ?? true) && patchFindings.length === 0;
      const passed = replayPassed && repoBenchAssertionsPass(task, att.outputExcerpt);
      verdictsOut.push({ ...integrity, effectivePassed: passed });
      const presetId = att.presetId ?? defaultPresetByModel.get(att.modelId) ?? "structured-tools";
      const agentWallMs = att.agentWallMs ?? 0;
      const verifyLatencyMs = att.verifyLatencyMs ?? 0;
      telemetryOut.push({
        taskId: att.taskId,
        presetId,
        passed,
        inputTokens: att.inputTokens,
        cachedInputTokens: att.cachedInputTokens ?? 0,
        outputTokens: att.outputTokens,
        agentWallMs,
        totalTaskWallMs: agentWallMs + verifyLatencyMs,
        ...(att.agentWallMs === undefined ? { agentWallMsMissing: true } : {}),
        ...(att.agentWallMs === undefined || att.verifyLatencyMs === undefined ? { totalTaskWallMsMissing: true } : {}),
        ...(att.traceLatencySamplesMs ? { traceLatencySamplesMs: [...att.traceLatencySamplesMs] } : {}),
        ...(att.traceLatencyMaxMs !== undefined ? { traceLatencyMaxMs: att.traceLatencyMaxMs } : {}),
        ...(att.reportedP95Ms !== undefined ? { reportedP95Ms: att.reportedP95Ms } : {}),
        ...(att.claimedP99Ms !== undefined ? { claimedP99Ms: att.claimedP99Ms } : {}),
        toolCalls: [...(att.toolCalls ?? [])],
        refusalOutcome: att.refusalOutcome ?? "none",
        requestedModel: att.modelId,
        servedModel: att.servedModel ?? att.modelId,
      });
      return {
        passed: replayPassed,
        exitCode,
        ...(att.outputExcerpt !== undefined ? { outputExcerpt: att.outputExcerpt } : {}),
        latencyMs: verifyLatencyMs,
      };
    },
    cleanupWorktree: async () => {},
  };
}
