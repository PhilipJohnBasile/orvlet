// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Fail-closed Desktop Main admission gates backed by `model-factory-gates.ts` (row #3419;
 * specs/council-cpu-training-residency-gates.md, specs/model-foundry.md).
 * Invoked before spawning `orvlet-engine` for MLX quantization, recipe requantization, and
 * native LoRA / MoE merges. Pure CPU, zero sync I/O.
 */
import {
  evaluateFm54CompressionGate,
  evaluateFm66CrossConverterMerge,
  filterFm72HybridMoeQloraTargets,
  runFm77StandalonePackagerSelfTest,
  validateFm76PostTrainingPipeline,
  verifyFm75SpdxProvenanceFence,
  type Fm54CompressionGateInput,
  type Fm66MoeMergeGateInput,
  type Fm76StageSpec,
  type PackagedRuntimeEntry,
  type SpdxArtifactInput,
} from "@orvlet/shared/train-and-export/model-factory-gates";

export interface QuantizationFactoryGateOptions {
  readonly compressionGate?: Fm54CompressionGateInput;
  readonly spdxProvenance?: readonly SpdxArtifactInput[];
}

export interface MergeFactoryGateOptions {
  readonly crossConverterMerge?: Fm66MoeMergeGateInput;
  readonly postTrainingPipeline?: {
    readonly stages: readonly Fm76StageSpec[];
    readonly baselineAcceptancePct: number;
    readonly postTrainAcceptancePct: number;
    readonly tokPerCycle: number;
    readonly kflashToolBoundaryParityOk?: boolean;
    readonly attemptPromotionWithoutRefit?: boolean;
  };
  readonly hybridMoeQlora?: {
    readonly allParameters: readonly string[];
    readonly requestedTrainableOverrides?: readonly string[];
    readonly unloadNonTrainingResidentSeats?: boolean;
  };
  readonly spdxProvenance?: readonly SpdxArtifactInput[];
}

export type PipelineFactoryGateVerdict =
  | { readonly ok: true; readonly warnings: readonly string[] }
  | { readonly ok: false; readonly code: string; readonly error: string };

/**
 * Admits MLX quantization and recipe requantization jobs fail-closed against FM #54 (PTQ-first,
 * non-regression, terminal-EOS KL anchor, DEV budget, CARRIER_ONLY release block) and FM #75
 * (verbatim SPDX Apache-2.0 / MIT / BSD provenance fence).
 */
export function admitQuantizationFactoryGates(
  options?: QuantizationFactoryGateOptions,
): PipelineFactoryGateVerdict {
  const warnings: string[] = [];
  if (options?.compressionGate) {
    const compression = evaluateFm54CompressionGate(options.compressionGate);
    if (!compression.ok) {
      return {
        ok: false,
        code: compression.code,
        error: `Model Factory compression gate refused (${compression.code}): ${compression.reason}`,
      };
    }
    warnings.push(...compression.warnings);
  }
  if (options?.spdxProvenance) {
    const spdx = verifyFm75SpdxProvenanceFence(options.spdxProvenance);
    if (!spdx.ok) {
      return {
        ok: false,
        code: spdx.code,
        error: `Model Factory SPDX provenance gate refused (${spdx.code}): ${spdx.reason}`,
      };
    }
  }
  return { ok: true, warnings };
}

/**
 * Admits native LoRA / MoE merge jobs fail-closed against FM #66 (HF 1+w vs MLX w RMSNorm relL2
 * and >=98% top-8 routing overlap), FM #72 (frozen router/norm/embedding hybrid MoE QLoRA),
 * FM #76 (SFT merge before ld_alpha=0.1 DPO + SpecOPD refit), and FM #75 (SPDX provenance).
 */
export function admitMergeFactoryGates(
  options?: MergeFactoryGateOptions,
): PipelineFactoryGateVerdict {
  if (options?.crossConverterMerge) {
    const merge = evaluateFm66CrossConverterMerge(options.crossConverterMerge);
    if (!merge.ok) {
      return {
        ok: false,
        code: merge.code,
        error: `Model Factory cross-converter merge gate refused (${merge.code}): ${merge.reason}`,
      };
    }
  }
  if (options?.hybridMoeQlora) {
    const qlora = filterFm72HybridMoeQloraTargets(options.hybridMoeQlora);
    if (!qlora.ok) {
      return {
        ok: false,
        code: qlora.code,
        error: `Model Factory hybrid MoE QLoRA gate refused (${qlora.code}): ${qlora.reason}`,
      };
    }
  }
  if (options?.postTrainingPipeline) {
    const pipeline = validateFm76PostTrainingPipeline(options.postTrainingPipeline);
    if (!pipeline.ok) {
      return {
        ok: false,
        code: pipeline.code,
        error: `Model Factory post-training pipeline gate refused (${pipeline.code}): ${pipeline.reason}`,
      };
    }
  }
  if (options?.spdxProvenance) {
    const spdx = verifyFm75SpdxProvenanceFence(options.spdxProvenance);
    if (!spdx.ok) {
      return {
        ok: false,
        code: spdx.code,
        error: `Model Factory SPDX provenance gate refused (${spdx.code}): ${spdx.reason}`,
      };
    }
  }
  return { ok: true, warnings: [] };
}

/** Admits standalone packaged runtime exports against FM #77 (syntax, path-leak, negative-control SLA) and FM #75. */
export function admitPackagerReleaseGate(input: {
  readonly files: readonly PackagedRuntimeEntry[];
  readonly negativeControlSlaRejected: boolean;
  readonly spdxProvenance?: readonly SpdxArtifactInput[];
}): PipelineFactoryGateVerdict {
  const packager = runFm77StandalonePackagerSelfTest({
    files: input.files,
    negativeControlSlaRejected: input.negativeControlSlaRejected,
  });
  if (!packager.ok) {
    return {
      ok: false,
      code: packager.code,
      error: `Model Factory standalone packager self-test refused (${packager.code}): ${packager.reason}`,
    };
  }
  if (input.spdxProvenance) {
    const spdx = verifyFm75SpdxProvenanceFence(input.spdxProvenance);
    if (!spdx.ok) {
      return {
        ok: false,
        code: spdx.code,
        error: `Model Factory SPDX provenance gate refused (${spdx.code}): ${spdx.reason}`,
      };
    }
  }
  return { ok: true, warnings: [] };
}
