// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Live n=60 score-once holdout certification runner (Row 3425, docs/architecture):
// wires atomic O_EXCL certification locking, verifyPartitions, scoreOnce, cloud-ceiling
// internal_eval_only quarantine, and immutable 0o444 O_EXCL holdout seal persistence.
import { access } from "node:fs/promises";
import { resolve } from "node:path";
import {
  assertNoCloudCeilingExportLeakage,
  classifyEvalArmQuarantine,
  scoreOnce,
  verifyPartitions,
  type EvalArmProvenance,
  type EvalArmQuarantineClass,
  type EvalArmQuarantineVerdict,
} from "@orvlet/shared/eval-isolation-gates";
import {
  HoldoutAlreadySealedError,
  persistImmutableHoldoutSeal,
  verifyImmutableHoldoutSeal,
  withCertificationLock,
  type PersistedHoldoutSeal,
} from "@orvlet/shared/node/holdout-seal-store";
import { createServiceLogger } from "../logger/serviceLogger.js";

const logger = createServiceLogger("holdout-certification-runner");

export interface HoldoutPartitionTask {
  readonly id: string;
  readonly repo: string;
}

export interface HoldoutPairedOutcome {
  readonly id: string;
  readonly baseline: boolean;
  readonly candidate: boolean;
}

export interface HoldoutCertificationRequest {
  readonly benchmarkId: string;
  readonly holdoutManifestSha256: string;
  readonly sealPath: string;
  readonly lockPath?: string;
  readonly devTasks: readonly HoldoutPartitionTask[];
  readonly sealedTasks: readonly HoldoutPartitionTask[];
  readonly registeredBudgetMs: number;
  readonly baselineBudgetMs: number;
  readonly candidateBudgetMs: number;
  readonly candidate: EvalArmProvenance;
  readonly baseline: EvalArmProvenance;
  readonly outcomes: readonly HoldoutPairedOutcome[];
  readonly sealedAtIso?: string;
  /** When true, fails closed if either evaluation arm is cloud-ceiling quarantined. */
  readonly requireHarvestEligible?: boolean;
}

export interface HoldoutCertificationReceipt {
  readonly schemaVersion: 1;
  readonly benchmarkId: string;
  readonly sealPath: string;
  readonly certified: boolean;
  readonly netWins: number;
  readonly wins: number;
  readonly losses: number;
  readonly bothPass: number;
  readonly bothFail: number;
  readonly oneSidedMcNemarPValue: number;
  readonly twoSidedMcNemarPValue: number;
  readonly quarantine: EvalArmQuarantineClass;
  readonly harvestAllowed: boolean;
  readonly mirrorExportAllowed: boolean;
  readonly armQuarantine: {
    readonly candidate: EvalArmQuarantineVerdict;
    readonly baseline: EvalArmQuarantineVerdict;
  };
  readonly seal: PersistedHoldoutSeal;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Executes a single-shot n=60 McNemar holdout certification under an atomic `O_EXCL` lock.
 * Fails closed before scoring if the holdout seal already exists, partitions overlap, budgets
 * differ, or harvest eligibility is violated by a cloud-ceiling `internal_eval_only` arm.
 */
export async function runHoldoutCertification(
  request: HoldoutCertificationRequest,
): Promise<HoldoutCertificationReceipt> {
  const sealPath = resolve(request.sealPath);
  const lockPath = resolve(request.lockPath ?? `${sealPath}.lock`);

  const candidateVerdict = classifyEvalArmQuarantine(request.candidate);
  const baselineVerdict = classifyEvalArmQuarantine(request.baseline);
  const quarantine: EvalArmQuarantineClass =
    candidateVerdict.classification === "internal_eval_only" ||
    baselineVerdict.classification === "internal_eval_only"
      ? "internal_eval_only"
      : "local_open";
  const harvestAllowed = quarantine === "local_open";
  const mirrorExportAllowed = quarantine === "local_open";

  if (request.requireHarvestEligible === true) {
    assertNoCloudCeilingExportLeakage([request.candidate, request.baseline]);
  }

  return withCertificationLock(
    lockPath,
    async () => {
      if (await fileExists(sealPath)) {
        throw new HoldoutAlreadySealedError(sealPath);
      }

      verifyPartitions(request.devTasks, request.sealedTasks);

      let consumed = false;
      const scored = scoreOnce(
        {
          seal: request.holdoutManifestSha256,
          dev: request.devTasks,
          sealed: request.sealedTasks,
          budgetMs: request.registeredBudgetMs,
        },
        request.outcomes,
        request.baselineBudgetMs,
        request.candidateBudgetMs,
        () => {
          if (consumed) return false;
          consumed = true;
          return true;
        },
      );

      const bothPass = request.outcomes.filter((pair) => pair.candidate && pair.baseline).length;
      const bothFail = request.outcomes.filter((pair) => !pair.candidate && !pair.baseline).length;

      const persisted = await persistImmutableHoldoutSeal(sealPath, {
        benchmarkId: request.benchmarkId,
        holdoutManifestSha256: request.holdoutManifestSha256,
        candidateId: candidateVerdict.modelId,
        baselineId: baselineVerdict.modelId,
        totalCases: request.sealedTasks.length,
        candidateWins: scored.wins,
        baselineWins: scored.losses,
        bothPass,
        bothFail,
        repoOverlapCount: 0,
        quarantine,
        ...(request.sealedAtIso ? { sealedAtIso: request.sealedAtIso } : {}),
      });

      const verified = await verifyImmutableHoldoutSeal(sealPath);
      if (!verified.ok || verified.seal.sealSha256 !== persisted.sealSha256) {
        throw new Error(
          verified.ok
            ? "Persisted holdout seal digest diverged immediately after write."
            : `Persisted holdout seal failed post-write verification (${verified.code}): ${verified.message}`,
        );
      }

      logger.info(
        undefined,
        `Sealed n=60 holdout '${request.benchmarkId}' certified=${scored.certified} netWins=${scored.netWins} quarantine=${quarantine}`,
      );

      return {
        schemaVersion: 1,
        benchmarkId: request.benchmarkId,
        sealPath,
        certified: scored.certified,
        netWins: scored.netWins,
        wins: scored.wins,
        losses: scored.losses,
        bothPass,
        bothFail,
        oneSidedMcNemarPValue: scored.p,
        twoSidedMcNemarPValue: verified.seal.exactMcNemarPValue,
        quarantine,
        harvestAllowed,
        mirrorExportAllowed,
        armQuarantine: {
          candidate: candidateVerdict,
          baseline: baselineVerdict,
        },
        seal: verified.seal,
      };
    },
    { benchmarkId: request.benchmarkId },
  );
}
