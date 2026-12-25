// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure Weight-Space Programming KL-divergence mixed-precision quantization search (row 3273,
// specs/wsp-kld-quantization.md). Zero I/O, zero network, strictly deterministic offline math.
import { isFloatDtype } from "./weight-space/safetensors.js";
import {
  computeRecipeAverageBpw,
  effectiveTensorBpw,
  evaluateLogitBatchKld,
  verifyWspKldRecipeIntegrity,
  WSP_KLD_ALLOWED_BITS,
  WSP_KLD_BPW_TOLERANCE,
  WSP_KLD_MIN_IMPROVEMENT,
  WspKldError,
  type WspKldBits,
  type WspKldGroupSize,
  type WspKldRecipe,
  type WspKldSearchOptions,
  type WspKldSearchOutput,
  type WspKldStepRecord,
  type WspKldTensorAllocation,
  type WspKldTensorDescriptor,
} from "./wsp-kld-types.js";

export * from "./wsp-kld-types.js";

function chooseGroupSize(lastDim: number, preferred: WspKldGroupSize): WspKldGroupSize | null {
  const order: readonly WspKldGroupSize[] =
    preferred === 128 ? [128, 64, 32] : preferred === 64 ? [64, 128, 32] : [32, 64, 128];
  for (const g of order) if (lastDim % g === 0) return g;
  return null;
}

export function scoreTensorSensitivity(tensor: WspKldTensorDescriptor): number {
  const lower = tensor.name.toLowerCase();
  let roleWeight = 1.0;
  if (/(?:lm_head|output\.weight|embed_tokens|token_embd)/u.test(lower)) roleWeight = 2.6;
  else if (/(?:router|mlp\.gate\.weight|gate_inp)/u.test(lower)) roleWeight = 2.4;
  else if (/(?:down_proj|ffn_down|o_proj|attn_output)/u.test(lower)) roleWeight = 1.75;
  else if (/(?:q_proj|k_proj|v_proj|attn_q|attn_k|attn_v)/u.test(lower)) roleWeight = 1.45;
  else if (/(?:up_proj|gate_proj|ffn_up|ffn_gate)/u.test(lower)) roleWeight = 0.85;
  const layerMatch = /(?:layers|blk)\.(\d+)\./u.exec(lower);
  const layerBoost = layerMatch && Number(layerMatch[1]) === 0 ? 1.25 : 1.0;
  const absMean = Math.max(1e-6, tensor.absMean ?? 0.05);
  const outlierRatio = tensor.maxAbs && tensor.maxAbs > 0 ? Math.min(20, tensor.maxAbs / absMean) / 4 : 1.0;
  const varianceFactor = tensor.variance && tensor.variance > 0 ? 1 + Math.min(3, Math.sqrt(tensor.variance)) : 1.0;
  return Number((roleWeight * layerBoost * Math.max(0.5, outlierRatio) * varianceFactor).toFixed(6));
}

function withRecalculatedBpw(recipe: WspKldRecipe, allocations: readonly WspKldTensorAllocation[]): WspKldRecipe {
  return { ...recipe, allocations, averageBpw: computeRecipeAverageBpw(allocations) };
}

export function buildUniformBaselineRecipe(
  tensors: readonly WspKldTensorDescriptor[],
  targetBpw: number,
  preferredGroupSize: WspKldGroupSize = 64,
): WspKldRecipe {
  if (!Number.isFinite(targetBpw) || targetBpw < 2 || targetBpw > 8.5) {
    throw new WspKldError("Target bits-per-weight must be between 2.0 and 8.5.");
  }
  const preferredGroup: WspKldGroupSize = targetBpw < 2.5 ? 128 : preferredGroupSize;
  let defaultBits: WspKldBits = 2;
  for (const bits of WSP_KLD_ALLOWED_BITS) {
    if (bits + 32 / preferredGroup <= targetBpw + WSP_KLD_BPW_TOLERANCE) defaultBits = bits;
  }
  let totalParameters = 0;
  let quantizableParameters = 0;
  const allocations: WspKldTensorAllocation[] = tensors.map((tensor) => {
    totalParameters += tensor.elements;
    const lastDim = tensor.shape[tensor.shape.length - 1] ?? 0;
    const groupSize = isFloatDtype(tensor.dtype) && tensor.shape.length >= 2 ? chooseGroupSize(lastDim, preferredGroup) : null;
    const sensitivity = scoreTensorSensitivity(tensor);
    if (!groupSize) {
      return {
        name: tensor.name, dtype: tensor.dtype, shape: [...tensor.shape], elements: tensor.elements,
        quantizable: false, keep: true, rebalanceScale: 1,
        effectiveBpw: effectiveTensorBpw({ keep: true, dtype: tensor.dtype }), sensitivity,
      };
    }
    quantizableParameters += tensor.elements;
    const effectiveBpw = effectiveTensorBpw({ keep: false, dtype: tensor.dtype, bits: defaultBits, groupSize });
    return {
      name: tensor.name, dtype: tensor.dtype, shape: [...tensor.shape], elements: tensor.elements,
      quantizable: true, keep: false, bits: defaultBits, groupSize, rebalanceScale: 1, effectiveBpw, sensitivity,
    };
  });
  return {
    version: 1, targetBpw, defaultBits, defaultGroupSize: preferredGroup,
    averageBpw: computeRecipeAverageBpw(allocations), totalParameters, quantizableParameters, allocations,
  };
}

function stepBits(current: WspKldBits, delta: 1 | -1): WspKldBits | null {
  const index = WSP_KLD_ALLOWED_BITS.indexOf(current);
  return WSP_KLD_ALLOWED_BITS[index + delta] ?? null;
}

function mutateAllocation(
  alloc: WspKldTensorAllocation,
  patch: Partial<Pick<WspKldTensorAllocation, "bits" | "rebalanceScale">>,
): WspKldTensorAllocation {
  const bits = patch.bits ?? alloc.bits;
  const rebalanceScale = patch.rebalanceScale ?? alloc.rebalanceScale;
  return {
    ...alloc,
    bits,
    rebalanceScale,
    effectiveBpw: effectiveTensorBpw({ keep: alloc.keep, dtype: alloc.dtype, bits, groupSize: alloc.groupSize }),
  };
}

function recipeSignature(recipe: WspKldRecipe): string {
  return recipe.allocations.map((a) => `${a.name}:${a.bits ?? "k"}:${a.rebalanceScale}`).join("|");
}

interface Proposal {
  readonly action: WspKldStepRecord["action"];
  readonly description: string;
  readonly recipe: WspKldRecipe;
}

function proposeNextCandidate(
  best: WspKldRecipe,
  attempt: number,
  rebalanceEnabled: boolean,
  triedSignatures: Set<string>,
): Proposal | null {
  const quantizable = best.allocations
    .map((alloc, index) => ({ alloc, index }))
    .filter((item) => item.alloc.quantizable && !item.alloc.keep && item.alloc.bits !== undefined);
  if (quantizable.length === 0) return null;
  const byHighSens = [...quantizable].sort((a, b) => b.alloc.sensitivity - a.alloc.sensitivity || a.alloc.name.localeCompare(b.alloc.name));
  const byLowSens = [...quantizable].sort((a, b) => a.alloc.sensitivity - b.alloc.sensitivity || a.alloc.name.localeCompare(b.alloc.name));

  for (const high of byHighSens) {
    const up = stepBits(high.alloc.bits!, 1);
    if (!up) continue;
    const nextAllocs = best.allocations.map((a, i) => (i === high.index ? mutateAllocation(a, { bits: up }) : a));
    const candidate = withRecalculatedBpw(best, nextAllocs);
    if (candidate.averageBpw <= best.targetBpw + WSP_KLD_BPW_TOLERANCE && !triedSignatures.has(recipeSignature(candidate))) {
      triedSignatures.add(recipeSignature(candidate));
      return { action: "bit-upgrade", description: `Upgrade ${high.alloc.name} ${high.alloc.bits}b->${up}b within headroom`, recipe: candidate };
    }
  }

  const tryRebalance = (): Proposal | null => {
    if (!rebalanceEnabled) return null;
    for (const high of byHighSens) {
      for (const scale of [0.94, 0.88, 0.97, 0.82]) {
        if (Math.abs(high.alloc.rebalanceScale - scale) < 1e-6) continue;
        const nextAllocs = best.allocations.map((a, i) => (i === high.index ? mutateAllocation(a, { rebalanceScale: scale }) : a));
        const candidate = withRecalculatedBpw(best, nextAllocs);
        if (!triedSignatures.has(recipeSignature(candidate))) {
          triedSignatures.add(recipeSignature(candidate));
          return { action: "outlier-scale", description: `Rebalance ${high.alloc.name} clipping scale to ${scale.toFixed(2)}`, recipe: candidate };
        }
      }
    }
    return null;
  };

  if (rebalanceEnabled && attempt % 3 === 2) {
    const rebalanced = tryRebalance();
    if (rebalanced) return rebalanced;
  }

  for (const high of byHighSens) {
    const up = stepBits(high.alloc.bits!, 1);
    if (!up) continue;
    for (const low of byLowSens) {
      if (low.index === high.index || low.alloc.sensitivity >= high.alloc.sensitivity) continue;
      const down = stepBits(low.alloc.bits!, -1);
      if (!down) continue;
      const nextAllocs = [...best.allocations];
      nextAllocs[high.index] = mutateAllocation(high.alloc, { bits: up });
      nextAllocs[low.index] = mutateAllocation(low.alloc, { bits: down });
      let candidate = withRecalculatedBpw(best, nextAllocs);
      if (candidate.averageBpw > best.targetBpw + WSP_KLD_BPW_TOLERANCE) {
        for (const extra of byLowSens) {
          if (extra.index === high.index || extra.index === low.index || extra.alloc.sensitivity >= high.alloc.sensitivity) continue;
          const extraDown = stepBits(extra.alloc.bits!, -1);
          if (!extraDown) continue;
          nextAllocs[extra.index] = mutateAllocation(extra.alloc, { bits: extraDown });
          candidate = withRecalculatedBpw(best, nextAllocs);
          if (candidate.averageBpw <= best.targetBpw + WSP_KLD_BPW_TOLERANCE) break;
        }
      }
      if (candidate.averageBpw <= best.targetBpw + WSP_KLD_BPW_TOLERANCE && !triedSignatures.has(recipeSignature(candidate))) {
        triedSignatures.add(recipeSignature(candidate));
        return {
          action: "bit-rebalance",
          description: `Raise ${high.alloc.name} (${high.alloc.bits}b->${up}b), lower ${low.alloc.name} (${low.alloc.bits}b->${down}b)`,
          recipe: candidate,
        };
      }
    }
  }
  return tryRebalance();
}

export async function runWspKldQuantizationSearch(options: WspKldSearchOptions): Promise<WspKldSearchOutput> {
  if (!Number.isInteger(options.stepCap) || options.stepCap < 1 || options.stepCap > 64) {
    throw new WspKldError("Step cap must be an integer between 1 and 64.");
  }
  if (options.tensors.length === 0) throw new WspKldError("Checkpoint contains no tensors.");
  const baselineRecipe = buildUniformBaselineRecipe(options.tensors, options.targetBpw);
  if (baselineRecipe.quantizableParameters === 0) {
    throw new WspKldError("Checkpoint has no quantizable 2-D floating-point tensors.");
  }
  const baseBatch = await options.evaluator(baselineRecipe);
  const baseIntegrity = verifyWspKldRecipeIntegrity(baselineRecipe, options.tensors, baseBatch.reportedShapes);
  if (!baseIntegrity.ok) {
    throw new WspKldError(`Baseline recipe failed integrity verification: ${baseIntegrity.mismatches[0]?.message ?? "mismatch"}`);
  }
  const baselineMetrics = evaluateLogitBatchKld(baseBatch.referenceLogits, baseBatch.candidateLogits);
  let bestRecipe = baselineRecipe;
  let bestMetrics = baselineMetrics;
  let bestIntegrity = baseIntegrity;
  const history: WspKldStepRecord[] = [
    {
      step: 0, action: "baseline",
      description: `Uniform ${baselineRecipe.defaultBits}-bit baseline (g${baselineRecipe.defaultGroupSize})`,
      candidateKld: baselineMetrics.kld, bestKldAfter: baselineMetrics.kld, averageBpw: baselineRecipe.averageBpw,
      accepted: true, reason: "Verified uniform baseline",
    },
  ];
  const triedSignatures = new Set<string>([recipeSignature(baselineRecipe)]);
  let stepsExecuted = 0;
  let acceptedSteps = 0;

  for (let step = 1; step <= options.stepCap; step += 1) {
    const proposal = proposeNextCandidate(bestRecipe, step, options.rebalanceEnabled ?? true, triedSignatures);
    if (!proposal) break;
    stepsExecuted += 1;
    const preCheck = verifyWspKldRecipeIntegrity(proposal.recipe, options.tensors);
    if (!preCheck.ok) {
      history.push({
        step, action: proposal.action, description: proposal.description, candidateKld: null,
        bestKldAfter: bestMetrics.kld, averageBpw: proposal.recipe.averageBpw, accepted: false,
        reason: `Rejected pre-check: ${preCheck.mismatches[0]?.message ?? "invalid recipe"}`,
      });
      continue;
    }
    try {
      const batch = await options.evaluator(proposal.recipe);
      const postCheck = verifyWspKldRecipeIntegrity(proposal.recipe, options.tensors, batch.reportedShapes);
      if (!postCheck.ok) {
        history.push({
          step, action: proposal.action, description: proposal.description, candidateKld: null,
          bestKldAfter: bestMetrics.kld, averageBpw: proposal.recipe.averageBpw, accepted: false,
          reason: `Rejected shape/metadata check: ${postCheck.mismatches[0]?.message ?? "mismatch"}`,
        });
        continue;
      }
      const metrics = evaluateLogitBatchKld(batch.referenceLogits, batch.candidateLogits);
      const improved = metrics.kld < bestMetrics.kld - WSP_KLD_MIN_IMPROVEMENT;
      if (improved) {
        bestRecipe = proposal.recipe;
        bestMetrics = metrics;
        bestIntegrity = postCheck;
        acceptedSteps += 1;
      }
      history.push({
        step, action: proposal.action, description: proposal.description, candidateKld: metrics.kld,
        bestKldAfter: bestMetrics.kld, averageBpw: proposal.recipe.averageBpw, accepted: improved,
        reason: improved
          ? `Accepted (-${Math.max(0, baselineMetrics.kld - metrics.kld).toFixed(6)} vs baseline)`
          : "Rejected (no strict KLD improvement)",
      });
    } catch (error) {
      if (options.abortOnEvaluationError) throw error;
      history.push({
        step, action: proposal.action, description: proposal.description, candidateKld: null,
        bestKldAfter: bestMetrics.kld, averageBpw: proposal.recipe.averageBpw, accepted: false,
        reason: `Rejected evaluation error: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  const kldImprovement = Math.max(0, baselineMetrics.kld - bestMetrics.kld);
  const kldReductionPct = baselineMetrics.kld > 0 ? (kldImprovement / baselineMetrics.kld) * 100 : 0;
  return {
    baseline: { ...baselineMetrics, averageBpw: baselineRecipe.averageBpw, recipe: baselineRecipe },
    best: { ...bestMetrics, averageBpw: bestRecipe.averageBpw, recipe: bestRecipe, kldImprovement, kldReductionPct },
    beatUniformBaseline: bestMetrics.kld < baselineMetrics.kld - WSP_KLD_MIN_IMPROVEMENT,
    stepsExecuted,
    acceptedSteps,
    integrity: bestIntegrity,
    history,
  };
}
