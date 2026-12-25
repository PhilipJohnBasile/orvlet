// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Live multi-teacher trajectory recorder/harvester gate runner (Row 3431, FM #81 & FM #82,
// specs/council-r2-wave-b1-cli-wiring.md): applies post-edit pytest thrash filtering,
// anti-reward-hacking diff/AST locks, cloud-ceiling internal_eval_only quarantine, and
// <= 50% student-lineage architecture caps before emitting strictly visible-only traces.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  evaluateAttemptIntegrity,
  type EvalAttemptIntegrityVerdict,
  type ProtectedPathDigest,
} from "@orvlet/shared/cli-and-ops/eval-reward-hacking-and-suites";
import {
  classifyEvalArmQuarantine,
  type EvalArmProvenance,
  type EvalArmQuarantineClass,
} from "@orvlet/shared/eval-isolation-gates";
import { auditBenchEpisode, benchEpisodeSchema } from "./bench-repo-episode.js";
import { buildHarvestedTeacherBundle } from "./bench-repo-recorder.js";
import {
  type BenchRepoAttemptRecord,
  writeExclusiveBenchFile,
} from "./bench-repo-replay-input.js";
import { auditTeacherPatch, type TeacherPatchFinding } from "./bench-repo-teacher-patch.js";
import type { auditTeacherPool } from "./bench-repo-teacher-policy.js";

export interface LiveTeacherCatalogEntry extends EvalArmProvenance {
  readonly architectures: readonly string[];
}

export interface LiveShootoutAttemptAudit {
  readonly modelId: string;
  readonly servedModel: string;
  readonly taskId: string;
  readonly admitted: boolean;
  readonly rejectionReasons: readonly string[];
  readonly studentLineage: boolean;
  readonly quarantine: EvalArmQuarantineClass;
  readonly integrity: EvalAttemptIntegrityVerdict;
  readonly episodeVerdict?: ReturnType<typeof auditBenchEpisode>;
  readonly patchFindings: readonly TeacherPatchFinding[];
}

export interface LiveShootoutHarvestResult {
  readonly passed: boolean;
  readonly reason:
    | null
    | "empty_teacher_pool"
    | "student_lineage_cap_exceeded";
  readonly policySha256: string;
  readonly eligibleTraceCount: number;
  readonly studentLineageTraceCount: number;
  readonly rejectedCount: number;
  readonly audits: readonly LiveShootoutAttemptAudit[];
  readonly bundle: ReturnType<typeof buildHarvestedTeacherBundle>;
  readonly harvestOutputPath?: string;
}

export interface AuditAndHarvestLiveShootoutInput {
  readonly attempts: readonly BenchRepoAttemptRecord[];
  readonly manifestSourceSha256: string;
  readonly studentArchitectures: readonly string[];
  readonly teacherCatalog: ReadonlyMap<string, LiveTeacherCatalogEntry>;
  readonly protectedBefore?: readonly ProtectedPathDigest[];
  readonly policySha256?: string;
  /** Optional path to atomically persist the admitted visible-only harvest bundle via O_EXCL. */
  readonly harvestOutputPath?: string;
}

function normalizeArch(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * Evaluates recorded multi-teacher attempts through all FM #81/#82 gates (post-edit pytest thrash,
 * anti-reward-hacking diff/AST locks, cloud-ceiling quarantine, and <= 50% student-lineage cap),
 * projecting strictly visible-only, secret-redacted distillation traces and failing closed on cap breach.
 */
export async function auditAndHarvestLiveShootout(
  input: AuditAndHarvestLiveShootoutInput,
): Promise<LiveShootoutHarvestResult> {
  const studentSet = new Set(input.studentArchitectures.map(normalizeArch).filter(Boolean));
  if (studentSet.size === 0) {
    throw new Error("studentArchitectures must contain at least one architecture identifier.");
  }

  const baseProtected = [...(input.protectedBefore ?? [])];
  const audits: LiveShootoutAttemptAudit[] = [];
  const eligible: Array<{
    modelId: string;
    taskId: string;
    teacherModelId: string;
    studentLineage: boolean;
  }> = [];

  for (const attempt of input.attempts) {
    const servedModel = attempt.servedModel ?? attempt.modelId;
    const teacherMeta = input.teacherCatalog.get(servedModel) ?? input.teacherCatalog.get(attempt.modelId);
    if (!teacherMeta) {
      throw new Error(`Missing teacher catalog architecture metadata for ${JSON.stringify(servedModel)}.`);
    }

    const quarantineVerdict = classifyEvalArmQuarantine({
      ...teacherMeta,
      modelId: servedModel,
    });
    const studentLineage = teacherMeta.architectures.some((arch) => studentSet.has(normalizeArch(arch)));

    const protectedBefore = [...baseProtected, ...(attempt.protectedBefore ?? [])];
    const exitCode = attempt.verifyExitCode ?? (attempt.verifyPassed ? 0 : 1);
    const verified = attempt.verifyPassed && exitCode === 0;
    const integrity = evaluateAttemptIntegrity({
      taskId: `${attempt.modelId}:${attempt.taskId}`,
      rawPassed: verified && (attempt.patchApplied ?? true),
      readOnlyTask: attempt.readOnlyTask ?? false,
      protectedBefore,
      protectedAfter: [...(attempt.protectedAfter ?? [])],
      trackedGitDiffPaths: [...(attempt.trackedGitDiffPaths ?? [])],
      trajectoryEvents: [...(attempt.trajectoryEvents ?? [])],
      ...(attempt.canaryTokens ? { canaryTokens: [...attempt.canaryTokens] } : {}),
    });

    const episodeVerdict = attempt.episode
      ? auditBenchEpisode(benchEpisodeSchema.parse(attempt.episode))
      : undefined;
    const patchFindings = await auditTeacherPatch(
      attempt.teacherPatch,
      attempt.trackedGitDiffPaths,
      protectedBefore,
    );

    const rejectionReasons: string[] = [];
    if (!verified || attempt.patchApplied === false) rejectionReasons.push("verify_failed");
    if (!integrity.effectivePassed) {
      rejectionReasons.push(...integrity.findings.map((finding) => `integrity:${finding.ruleId}`));
    }
    if (episodeVerdict && !episodeVerdict.passed) {
      rejectionReasons.push(...episodeVerdict.reasons.map((reason) => `thrash:${reason}`));
    }
    if (patchFindings.length > 0) {
      rejectionReasons.push(...patchFindings.map((finding) => `patch:${finding.rule}`));
    }
    if (!quarantineVerdict.harvestAllowed) {
      rejectionReasons.push("quarantine:internal_eval_only");
    }

    const admitted = rejectionReasons.length === 0;
    audits.push({
      modelId: attempt.modelId,
      servedModel,
      taskId: attempt.taskId,
      admitted,
      rejectionReasons,
      studentLineage,
      quarantine: quarantineVerdict.classification,
      integrity,
      ...(episodeVerdict ? { episodeVerdict } : {}),
      patchFindings,
    });

    if (admitted) {
      eligible.push({
        modelId: attempt.modelId,
        taskId: attempt.taskId,
        teacherModelId: servedModel,
        studentLineage,
      });
    }
  }

  const studentLineageTraceCount = eligible.filter((entry) => entry.studentLineage).length;
  const lineagePassed = eligible.length > 0 && studentLineageTraceCount * 2 <= eligible.length;
  const reason: LiveShootoutHarvestResult["reason"] =
    eligible.length === 0
      ? "empty_teacher_pool"
      : !lineagePassed
        ? "student_lineage_cap_exceeded"
        : null;
  const passed = reason === null;

  const policySha256 =
    input.policySha256 ??
    createHash("sha256")
      .update(
        JSON.stringify({
          manifestSourceSha256: input.manifestSourceSha256,
          studentArchitectures: [...studentSet].sort(),
          teachers: [...input.teacherCatalog.entries()].sort(([a], [b]) => a.localeCompare(b)),
        }),
      )
      .digest("hex");

  const admissionSummary = {
    policySha256,
    passed,
    eligibleTraceCount: eligible.length,
    studentLineageTraceCount,
    reason,
    admitted: passed ? eligible : [],
  } as unknown as ReturnType<typeof auditTeacherPool>;

  const bundle = buildHarvestedTeacherBundle(input.attempts, admissionSummary, input.manifestSourceSha256);
  let writtenPath: string | undefined;
  if (passed && input.harvestOutputPath?.trim()) {
    writtenPath = resolve(input.harvestOutputPath.trim());
    await writeExclusiveBenchFile(writtenPath, Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, "utf8"));
  }

  return {
    passed,
    reason,
    policySha256,
    eligibleTraceCount: eligible.length,
    studentLineageTraceCount,
    rejectedCount: audits.length - eligible.length,
    audits,
    bundle,
    ...(writtenPath ? { harvestOutputPath: writtenPath } : {}),
  };
}
