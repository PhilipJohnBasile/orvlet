// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Post-Training, MoE Merge, SpecOPD & SPDX Provenance Gates (rows #3419, #3426;
 * FM #52, #54, #59b, #60d, #66, #72, #75, #76, #77, FT06, FT07;
 * specs/council-cpu-training-residency-gates.md). Pure domain gates.
 */
import { classicalSha256Hex } from "./classicalMlRow1616.js";

export type ModelFactoryFailure<Code extends string = string> = { readonly ok: false; readonly code: Code; readonly reason: string };
const fail = <C extends string>(code: C, reason: string): ModelFactoryFailure<C> => ({ ok: false, code, reason });

function logSoftmax(logits: readonly number[]): number[] | null {
  if (logits.length === 0 || logits.some((v) => !Number.isFinite(v))) return null;
  let maxVal = -Infinity;
  for (const v of logits) if (v > maxVal) maxVal = v;
  let sumExp = 0;
  for (const v of logits) sumExp += Math.exp(v - maxVal);
  const logZ = maxVal + Math.log(sumExp);
  return logits.map((v) => v - logZ);
}

export function forwardKlFromLogits(refLogits: readonly number[], candLogits: readonly number[]): number | null {
  if (refLogits.length === 0 || refLogits.length !== candLogits.length) return null;
  const refLp = logSoftmax(refLogits);
  const candLp = logSoftmax(candLogits);
  if (!refLp || !candLp) return null;
  let kl = 0;
  for (let i = 0; i < refLp.length; i++) {
    const pRef = Math.exp(refLp[i]!);
    if (pRef > 0) kl += pRef * (refLp[i]! - candLp[i]!);
  }
  return kl < 0 && kl >= -1e-12 ? 0 : kl;
}

// ---- 1. FM #52: Non-Whitespace BPE Anti-Echo, Deduplication & Newline Clip --------------------

export interface Fm52AntiEchoInput {
  readonly suffix: string;
  readonly encode: (text: string) => readonly number[];
  readonly decode: (tokenId: number) => string;
  readonly logits: readonly number[];
  readonly eosTokenId: number;
  readonly stepIndex: number;
  readonly nonEmptyCompletionRequired?: boolean;
  readonly ceLeakWeight?: number;
  readonly fklLeakWeight?: number;
}

export type Fm52AntiEchoResult =
  | {
      readonly ok: true;
      readonly sufSemId: number | null;
      readonly sufLstripId: number | null;
      readonly leadingWhitespaceLookaheadIds: readonly number[];
      readonly penalizedTokenIds: readonly number[];
      readonly bannedProbabilityMass: number;
      readonly unlikelihoodLoss: number;
    }
  | ModelFactoryFailure<"ANTI_ECHO_LOSS_LEAK" | "INVALID_LOGITS_OR_TOKEN_ID">;

export function extractFm52AntiEchoTargets(input: Fm52AntiEchoInput): Fm52AntiEchoResult {
  if ((input.ceLeakWeight ?? 0) !== 0 || (input.fklLeakWeight ?? 0) !== 0) {
    return fail("ANTI_ECHO_LOSS_LEAK", "Preflight requires 0.0 CE and 0.0 FKL weight leak onto anti-echo target positions.");
  }
  const lp = logSoftmax(input.logits);
  if (!lp || input.eosTokenId < 0 || input.eosTokenId >= lp.length) {
    return fail("INVALID_LOGITS_OR_TOKEN_ID", "Logits must be non-empty finite numbers containing eosTokenId.");
  }
  const leadingWs: number[] = [];
  let sufSemId: number | null = null;
  for (const id of input.encode(input.suffix)) {
    const piece = input.decode(id);
    if (/^\s+$/u.test(piece)) {
      if (leadingWs.length < 2) leadingWs.push(id);
    } else if (piece.length > 0) {
      sufSemId = id;
      break;
    }
  }
  const trimmed = input.suffix.replace(/^\s+/u, "");
  const lstripIds = trimmed.length > 0 ? input.encode(trimmed) : [];
  const candLstrip = lstripIds[0] !== undefined && !/^\s*$/u.test(input.decode(lstripIds[0])) ? lstripIds[0] : null;
  const semanticSet = new Set<number>();
  if (sufSemId !== null) semanticSet.add(sufSemId);
  if (candLstrip !== null) semanticSet.add(candLstrip);
  if (input.stepIndex === 0 && input.nonEmptyCompletionRequired !== false) semanticSet.add(input.eosTokenId);

  const penalizedTokenIds = [...semanticSet].sort((a, b) => a - b);
  if (penalizedTokenIds.some((id) => id < 0 || id >= lp.length)) return fail("INVALID_LOGITS_OR_TOKEN_ID", "Anti-echo token ID out of vocab bounds.");
  if (penalizedTokenIds.length === 0) {
    return { ok: true, sufSemId, sufLstripId: candLstrip, leadingWhitespaceLookaheadIds: leadingWs, penalizedTokenIds: [], bannedProbabilityMass: 0, unlikelihoodLoss: 0 };
  }
  const selectedLp = penalizedTokenIds.map((id) => lp[id]!);
  const maxSel = Math.max(...selectedLp);
  const logBanProb = maxSel + Math.log(selectedLp.reduce((acc, v) => acc + Math.exp(v - maxSel), 0));
  const bannedProbabilityMass = Math.min(1 - 1e-12, Math.exp(logBanProb));
  const unlikelihoodLoss = -Math.log(Math.max(1e-12, 1 - bannedProbabilityMass));
  return { ok: true, sufSemId, sufLstripId: candLstrip, leadingWhitespaceLookaheadIds: leadingWs, penalizedTokenIds, bannedProbabilityMass, unlikelihoodLoss };
}

export interface FimBenchmarkEntry { readonly id: string; readonly prefix: string; readonly suffix: string; readonly sourceFile: string }

export function deduplicateFm52FimBenchmark(
  entries: readonly FimBenchmarkEntry[],
  trainEntries: readonly Pick<FimBenchmarkEntry, "prefix" | "suffix" | "sourceFile">[] = [],
):
  | { readonly ok: true; readonly uniqueCount: number; readonly suiteSha256: string }
  | ModelFactoryFailure<"EMPTY_BENCHMARK" | "DUPLICATE_PREFIX_SUFFIX" | "DUPLICATE_SOURCE_FILE" | "TRAIN_EVAL_CONTAMINATION"> {
  if (entries.length === 0) return fail("EMPTY_BENCHMARK", "FIM benchmark suite cannot be empty.");
  const normPath = (p: string) => p.trim().replace(/\\/gu, "/").replace(/^\.\//u, "");
  const trainPairs = new Set(trainEntries.map((e) => `${e.prefix}\0${e.suffix}`));
  const trainFiles = new Set(trainEntries.map((e) => normPath(e.sourceFile)));
  const seenPairs = new Set<string>();
  const seenFiles = new Set<string>();
  const canonicalRows: string[] = [];
  for (const item of entries) {
    const pairKey = `${item.prefix}\0${item.suffix}`;
    const fileKey = normPath(item.sourceFile);
    if (!fileKey) return fail("DUPLICATE_SOURCE_FILE", `Entry '${item.id}' has an empty sourceFile.`);
    if (trainPairs.has(pairKey) || trainFiles.has(fileKey)) return fail("TRAIN_EVAL_CONTAMINATION", `Entry '${item.id}' contaminates training data.`);
    if (seenPairs.has(pairKey)) return fail("DUPLICATE_PREFIX_SUFFIX", `Duplicate (prefix, suffix) pair detected on '${item.id}'.`);
    if (seenFiles.has(fileKey)) return fail("DUPLICATE_SOURCE_FILE", `Duplicate sourceFile '${fileKey}' detected on '${item.id}'.`);
    seenPairs.add(pairKey);
    seenFiles.add(fileKey);
    canonicalRows.push(`${fileKey}\0${pairKey}`);
  }
  return { ok: true, uniqueCount: entries.length, suiteSha256: classicalSha256Hex(canonicalRows.sort().join("\n")) };
}

export function clipSingleLinePreservingNewline(completion: string): string {
  const nlIdx = completion.indexOf("\n");
  return nlIdx === -1 ? completion : completion.slice(0, nlIdx + 1);
}

// ---- 2. FM #54, FT07 & FM #59b: PTQ-First, Non-Regression, EOS KL, DEV Budget & Provenance ----

export interface Fm54CompressionGateInput {
  readonly requestedMode: "w8-ptq" | "w8-qat" | "w4-ptq" | "w4-qat";
  readonly denseParentScore: number;
  readonly candidateScore: number;
  readonly w8PtqControlScore?: number;
  readonly postHocAbsoluteFloor?: number;
  readonly maxAllowedParentDrop?: number;
  readonly redundantW8QatTolerance?: number;
  readonly parameterBillions?: number;
  readonly mlpBits?: number;
  readonly terminalEosRefLogits?: readonly number[];
  readonly terminalEosCandLogits?: readonly number[];
  readonly maxTerminalEosKl?: number;
  readonly devCandidatesEvaluated: number;
  readonly preRegisteredDevBudget: number;
  readonly disclosedCandidateHistoryCount: number;
  readonly disposition?: "RELEASE_CANDIDATE" | "CARRIER_ONLY";
  readonly attemptRelease?: boolean;
}

export type Fm54CompressionErrorCode =
  | "MISSING_ZERO_STEP_W8_PTQ_CONTROL"
  | "FM_REDUNDANT_W8_QAT"
  | "FM_POST_HOC_PARENT_CLIFF"
  | "PARENT_RELATIVE_REGRESSION"
  | "MISSING_TERMINAL_EOS_KL_ANCHOR"
  | "TERMINAL_EOS_KL_EXCEEDED"
  | "DEV_CANDIDATE_BUDGET_EXCEEDED"
  | "CARRIER_ONLY_RELEASE_BLOCKED";

export type Fm54CompressionGateResult =
  | { readonly ok: true; readonly parentDelta: number; readonly terminalEosKl: number | null; readonly warnings: readonly string[]; readonly quarantineTag: "CARRIER_ONLY" | null; readonly releaseEligible: boolean }
  | ModelFactoryFailure<Fm54CompressionErrorCode>;

export function evaluateFm54CompressionGate(input: Fm54CompressionGateInput): Fm54CompressionGateResult {
  const maxDrop = input.maxAllowedParentDrop ?? 0.005;
  if (input.postHocAbsoluteFloor !== undefined && input.postHocAbsoluteFloor > input.denseParentScore + 1e-9) {
    return fail("FM_POST_HOC_PARENT_CLIFF", "Post-hoc absolute threshold exceeds dense parent score capacity.");
  }
  if (input.devCandidatesEvaluated > input.preRegisteredDevBudget || input.disclosedCandidateHistoryCount < input.devCandidatesEvaluated) {
    return fail("DEV_CANDIDATE_BUDGET_EXCEEDED", "DEV candidate evaluations exceeded pre-registered budget or omitted candidate history.");
  }
  if (input.requestedMode === "w8-qat") {
    if (input.w8PtqControlScore === undefined || !Number.isFinite(input.w8PtqControlScore)) {
      return fail("MISSING_ZERO_STEP_W8_PTQ_CONTROL", "Zero-step uniform 8-bit PTQ control must run before any W8 QAT.");
    }
    if (input.denseParentScore - input.w8PtqControlScore <= (input.redundantW8QatTolerance ?? 0.003)) {
      return fail("FM_REDUNDANT_W8_QAT", "Zero-step 8-bit PTQ already matches dense parent within tolerance; W8 QAT is redundant.");
    }
  }
  let terminalEosKl: number | null = null;
  if (input.requestedMode === "w8-qat" || input.requestedMode === "w4-qat") {
    if (!input.terminalEosRefLogits || !input.terminalEosCandLogits) {
      return fail("MISSING_TERMINAL_EOS_KL_ANCHOR", "QAT requires explicit terminal-EOS (t = M) forward-KL anchoring.");
    }
    terminalEosKl = forwardKlFromLogits(input.terminalEosRefLogits, input.terminalEosCandLogits);
    if (terminalEosKl === null) return fail("MISSING_TERMINAL_EOS_KL_ANCHOR", "Invalid terminal-EOS logit vectors.");
    if (terminalEosKl > (input.maxTerminalEosKl ?? 0.05)) return fail("TERMINAL_EOS_KL_EXCEEDED", `Terminal-EOS KL (${terminalEosKl.toFixed(4)}) exceeds ceiling.`);
  }
  if (input.denseParentScore - input.candidateScore > maxDrop + 1e-9) {
    return fail("PARENT_RELATIVE_REGRESSION", `Candidate regressed by ${(input.denseParentScore - input.candidateScore).toFixed(4)} vs dense parent.`);
  }
  const isCarrier = input.disposition === "CARRIER_ONLY";
  if (isCarrier && input.attemptRelease === true) return fail("CARRIER_ONLY_RELEASE_BLOCKED", "CARRIER_ONLY artifact cannot waive release exit gates.");
  const warnings: string[] = [];
  if ((input.mlpBits ?? (input.requestedMode.startsWith("w4") ? 4 : 8)) <= 4 && (input.parameterBillions ?? 1.5) <= 4) {
    warnings.push("FM-W4-MLP-CLIFF: 4-bit MLP quantization on <=4B code specialists risks severe AST regression.");
  }
  return { ok: true, parentDelta: input.candidateScore - input.denseParentScore, terminalEosKl, warnings, quarantineTag: isCarrier ? "CARRIER_ONLY" : null, releaseEligible: !isCarrier };
}

export function validateFt07MassiveActivationOptimizer(input: {
  readonly rmsNormLrScale: number;
  readonly embedTokensLrScale: number;
  readonly qkvBiasLrScale: number;
  readonly forwardSelfKlActive: boolean;
  readonly weightDecay: number;
  readonly adamwBiasCorrection: boolean;
}): { readonly ok: true } | ModelFactoryFailure<"FT07_MASSIVE_ACTIVATION_UNSAFE"> {
  if (input.rmsNormLrScale !== 0 || Math.abs(input.embedTokensLrScale - 0.05) > 1e-9 || Math.abs(input.qkvBiasLrScale - 0.1) > 1e-9 || (input.forwardSelfKlActive && input.weightDecay !== 0) || !input.adamwBiasCorrection) {
    return fail("FT07_MASSIVE_ACTIVATION_UNSAFE", "FT07 requires 0.0x RMSNorm, 0.05x embed_tokens, 0.10x QKV bias, 0.0 Self-KL weight_decay, and AdamW bias_correction.");
  }
  return { ok: true };
}

const INSTRUCT_PROVENANCE_RE = /(?:^|[-_/])(?:instruct|it|chat)(?:$|[-_/])/iu;
const CHAT_JINJA_MARKER_RE = /<\|im_start\|>|\[INST\]|<start_of_turn>|<\|turn>|\{%-?\s*for\s+message\s+in\s+messages/u;

export function auditRawFimProvenance(input: {
  readonly modelId: string;
  readonly baseModel?: string;
  readonly chatTemplateJinja?: string | null;
}): { readonly ok: true; readonly rawBaseVerified: true } | ModelFactoryFailure<"INSTRUCT_CONTAMINATION_IN_RAW_FIM"> {
  if (INSTRUCT_PROVENANCE_RE.test(input.modelId) || (input.baseModel !== undefined && INSTRUCT_PROVENANCE_RE.test(input.baseModel))) {
    return fail("INSTRUCT_CONTAMINATION_IN_RAW_FIM", "Instruct/chat lineage cannot enter a raw base-model FIM leaderboard.");
  }
  if (input.chatTemplateJinja && CHAT_JINJA_MARKER_RE.test(input.chatTemplateJinja)) {
    return fail("INSTRUCT_CONTAMINATION_IN_RAW_FIM", "chat_template.jinja contains chat/instruction turn markers on a raw FIM entry.");
  }
  return { ok: true, rawBaseVerified: true };
}

// ---- 3. FM #66, #72, #76: Cross-Converter Merge, Routing Overlap, QLoRA & SpecOPD ------------

export interface Fm66MoeMergeGateInput {
  readonly baseRmsNorm: readonly number[];
  readonly donorRmsNorm: readonly number[];
  readonly donorConvention?: "mlx_direct" | "hf_zero_centered";
  readonly normalizeDonorZeroCentered?: boolean;
  readonly skipRmsNormMerge?: boolean;
  readonly maxRmsNormRelL2?: number;
  readonly preQuantTop8Experts: readonly (readonly number[])[];
  readonly postQuantTop8Experts: readonly (readonly number[])[];
  readonly minTop8Overlap?: number;
  readonly singlePassFp32ToQ4?: boolean;
  readonly routersNormsEmbeddingsFrozen?: boolean;
}

export function evaluateFm66CrossConverterMerge(
  input: Fm66MoeMergeGateInput,
): { readonly ok: true; readonly rmsNormRelL2: number; readonly top8RoutingOverlap: number } | ModelFactoryFailure<"RMSNORM_RELL2_EXCEEDED" | "ROUTING_OVERLAP_BELOW_98PCT" | "UNSAFE_REQUANT_OR_UNFROZEN_TRUNK"> {
  if (input.singlePassFp32ToQ4 === false || input.routersNormsEmbeddingsFrozen === false) {
    return fail("UNSAFE_REQUANT_OR_UNFROZEN_TRUNK", "MoE expert grafting requires frozen routers/norms/embeddings/lm_head and single-pass FP32->Q4.");
  }
  if (input.baseRmsNorm.length === 0 || input.baseRmsNorm.length !== input.donorRmsNorm.length) {
    return fail("RMSNORM_RELL2_EXCEEDED", "Base and donor RMSNorm vectors must be non-empty and equal length.");
  }
  const adjustedDonor = input.donorConvention === "hf_zero_centered" && input.normalizeDonorZeroCentered === true ? input.donorRmsNorm.map((w) => 1 + w) : input.donorRmsNorm;
  let diffSq = 0;
  let baseSq = 0;
  for (let i = 0; i < input.baseRmsNorm.length; i++) {
    const b = input.baseRmsNorm[i]!;
    const d = adjustedDonor[i]!;
    if (!Number.isFinite(b) || !Number.isFinite(d)) return fail("RMSNORM_RELL2_EXCEEDED", "Non-finite RMSNorm weight.");
    diffSq += (d - b) * (d - b);
    baseSq += b * b;
  }
  const rmsNormRelL2 = Math.sqrt(diffSq) / Math.max(Math.sqrt(baseSq), 1e-12);
  if (!input.skipRmsNormMerge && rmsNormRelL2 > (input.maxRmsNormRelL2 ?? 0.45)) {
    return fail("RMSNORM_RELL2_EXCEEDED", `RMSNorm relL2 (${rmsNormRelL2.toFixed(4)}) exceeds 0.45 (HF 1+w vs MLX w mismatch).`);
  }
  const { preQuantTop8Experts: pre, postQuantTop8Experts: post } = input;
  if (pre.length === 0 || pre.length !== post.length || pre.some((r, i) => r.length !== 8 || post[i]!.length !== 8 || new Set(r).size !== 8)) {
    return fail("ROUTING_OVERLAP_BELOW_98PCT", "Top-8 routing arrays must contain 8 distinct expert IDs per token.");
  }
  let matched = 0;
  for (let t = 0; t < pre.length; t++) {
    const postSet = new Set(post[t]!);
    for (const expId of pre[t]!) if (postSet.has(expId)) matched++;
  }
  const top8RoutingOverlap = matched / (pre.length * 8);
  if (top8RoutingOverlap < (input.minTop8Overlap ?? 0.98) - 1e-12) {
    return fail("ROUTING_OVERLAP_BELOW_98PCT", `Post-quant top-8 routing overlap (${(top8RoutingOverlap * 100).toFixed(2)}%) is below 98%.`);
  }
  return { ok: true, rmsNormRelL2: input.skipRmsNormMerge ? 0 : rmsNormRelL2, top8RoutingOverlap };
}

const FM72_TRAINABLE_RE =
  /(?:^|[./])(?:(?:self_attn|attn)\.(?:q|k|v|o)_proj|(?:linear_attn|gdn)\.(?:in_proj|out_proj|in_proj_qkvz|in_proj_ba)|shared_expert\.(?:gate_proj|up_proj|down_proj|gate_up_proj))(?:[./]|$)/u;
const FM72_FROZEN_CRITICAL_RE =
  /(?:^|[./])(?:router|moe_router|shared_expert_gate|(?:mlp|moe|block_sparse_moe)\.gate|norm|layernorm|rmsnorm|embed_tokens|lm_head|bd_[A-Za-z0-9_]*|A_log|dt_bias)(?:[./]|$)/u;

export function filterFm72HybridMoeQloraTargets(input: {
  readonly allParameters: readonly string[];
  readonly requestedTrainableOverrides?: readonly string[];
  readonly unloadNonTrainingResidentSeats?: boolean;
}):
  | { readonly ok: true; readonly trainableParameters: readonly string[]; readonly frozenParameters: readonly string[]; readonly trainableRouterParamCount: 0; readonly unloadNonTrainingResidentSeats: true }
  | ModelFactoryFailure<"FORBIDDEN_HYBRID_QLORA_TARGET" | "CO_RESIDENT_SEAT_UNLOAD_REQUIRED" | "EMPTY_HYBRID_QLORA_TARGETS"> {
  if (input.unloadNonTrainingResidentSeats === false) return fail("CO_RESIDENT_SEAT_UNLOAD_REQUIRED", "Non-training seats must unload during MoE QLoRA.");
  for (const override of input.requestedTrainableOverrides ?? []) {
    if (FM72_FROZEN_CRITICAL_RE.test(override) || !FM72_TRAINABLE_RE.test(override)) {
      return fail("FORBIDDEN_HYBRID_QLORA_TARGET", `Parameter '${override}' must stay frozen.`);
    }
  }
  const trainableParameters = input.allParameters.filter((p) => !FM72_FROZEN_CRITICAL_RE.test(p) && FM72_TRAINABLE_RE.test(p));
  if (trainableParameters.length === 0) return fail("EMPTY_HYBRID_QLORA_TARGETS", "No Full-Attn, GDN, or shared_expert targets matched.");
  const trainSet = new Set(trainableParameters);
  return { ok: true, trainableParameters, frozenParameters: input.allParameters.filter((p) => !trainSet.has(p)), trainableRouterParamCount: 0, unloadNonTrainingResidentSeats: true };
}

export interface Fm76StageSpec { readonly kind: "sft-lora" | "merge-sft-lora" | "ld-alpha-dpo" | "specopd-refit"; readonly ldAlpha?: number }

export function validateFm76PostTrainingPipeline(input: {
  readonly stages: readonly Fm76StageSpec[];
  readonly baselineAcceptancePct: number;
  readonly postTrainAcceptancePct: number;
  readonly tokPerCycle: number;
  readonly kflashToolBoundaryParityOk?: boolean;
  readonly attemptPromotionWithoutRefit?: boolean;
}):
  | { readonly ok: true; readonly dropPct: number; readonly requiresSpecOpdRefit: boolean; readonly specOpdRefitScheduled: boolean }
  | ModelFactoryFailure<"SFT_MUST_MERGE_BEFORE_LD_DPO" | "INVALID_LD_ALPHA" | "SPECOPD_REFIT_REQUIRED" | "KFLASH_TOOL_PARITY_FAILED"> {
  if (input.kflashToolBoundaryParityOk === false) return fail("KFLASH_TOOL_PARITY_FAILED", "KFlash greedy tool-boundary parity check failed.");
  let sawSft = false;
  let mergedSft = false;
  let specOpdRefitScheduled = false;
  for (const stage of input.stages) {
    if (stage.kind === "sft-lora") {
      sawSft = true;
      mergedSft = false;
    } else if (stage.kind === "merge-sft-lora") {
      if (!sawSft) return fail("SFT_MUST_MERGE_BEFORE_LD_DPO", "Cannot merge SFT LoRA before running sft-lora.");
      mergedSft = true;
    } else if (stage.kind === "ld-alpha-dpo") {
      if (sawSft && !mergedSft) return fail("SFT_MUST_MERGE_BEFORE_LD_DPO", "SFT LoRA must merge into trunk before ld_alpha DPO.");
      if ((stage.ldAlpha ?? 0.1) !== 0.1) return fail("INVALID_LD_ALPHA", "Post-SFT DPO requires ld_alpha = 0.1.");
    } else if (stage.kind === "specopd-refit") {
      specOpdRefitScheduled = true;
    }
  }
  const toPct = (v: number) => (v <= 1 && input.baselineAcceptancePct <= 1 ? v * 100 : v);
  const dropPct = toPct(input.baselineAcceptancePct) - toPct(input.postTrainAcceptancePct);
  const requiresSpecOpdRefit = dropPct > 3 || input.tokPerCycle < 4.5;
  if (requiresSpecOpdRefit && !specOpdRefitScheduled && input.attemptPromotionWithoutRefit !== false) {
    return fail("SPECOPD_REFIT_REQUIRED", `SpecOPD refit required (dropPct=${dropPct.toFixed(2)}%, tokPerCycle=${input.tokPerCycle}).`);
  }
  return { ok: true, dropPct, requiresSpecOpdRefit, specOpdRefitScheduled };
}

// ---- 4. FM #75 & #77: Verbatim SPDX Provenance Fence & Standalone Packager Self-Test ----------

export const ALLOWED_SHIPPED_SPDX_IDS = ["Apache-2.0", "MIT", "BSD-2-Clause", "BSD-3-Clause"] as const;
export type AllowedShippedSpdxId = (typeof ALLOWED_SHIPPED_SPDX_IDS)[number];

const MODIFIED_MIT_RE =
  /modified[\s-]+mit|devstral[\s-]*2|non-production|may\s+not\s+use\s+(?:the\s+)?(?:model|output)s?\s+to\s+train|excluding\s+commercial|mistral\s+ai\s+non-production|competitive\s+model/iu;
const QWEN_CLAUSE2_RE = /qwen(?:\s+community)?\s+license|tongyi\s+qianwen|ai\s+work\s+assistant|100\s+million\s+monthly\s+active\s+users|clause\s*2\b/iu;
const OPENMDW_RE = /openmdw(?:-1\.1)?|open\s+model\s+data\s*(?:&|and)\s*weights/iu;
const GPL_RE = /gnu\s+(?:affero\s+|lesser\s+)?general\s+public\s+license|\b(?:a|l)?gpl(?:-[23]\.0)?\b/iu;

export interface SpdxArtifactInput {
  readonly artifactName: string;
  readonly spdxId: string;
  readonly verbatimLicenseText: string;
  readonly sourceRepository?: string;
}

export type Fm75SpdxFenceErrorCode =
  | "MODIFIED_MIT_FORBIDDEN"
  | "QWEN_COMMUNITY_CLAUSE2_FORBIDDEN"
  | "OPENMDW_FORBIDDEN"
  | "COPYLEFT_GPL_FORBIDDEN"
  | "UNVERIFIED_SPDX_FORBIDDEN";

export function verifyFm75SpdxProvenanceFence(
  artifacts: readonly SpdxArtifactInput[],
): { readonly ok: true; readonly verifiedCount: number } | ModelFactoryFailure<Fm75SpdxFenceErrorCode> {
  if (artifacts.length === 0) return fail("UNVERIFIED_SPDX_FORBIDDEN", "At least one artifact provenance record is required.");
  for (const art of artifacts) {
    const combined = `${art.artifactName}\n${art.spdxId}\n${art.sourceRepository ?? ""}\n${art.verbatimLicenseText}`;
    if (QWEN_CLAUSE2_RE.test(combined)) return fail("QWEN_COMMUNITY_CLAUSE2_FORBIDDEN", `Artifact '${art.artifactName}' triggers Qwen Community License 1.0 / Clause 2 fence.`);
    if (OPENMDW_RE.test(combined)) return fail("OPENMDW_FORBIDDEN", `Artifact '${art.artifactName}' uses OpenMDW-1.1.`);
    if (GPL_RE.test(combined) || /(?:^|\/)pylint(?:$|[-_/])/iu.test(`${art.artifactName} ${art.sourceRepository ?? ""}`)) {
      return fail("COPYLEFT_GPL_FORBIDDEN", `Artifact '${art.artifactName}' carries copyleft GPL/pylint provenance.`);
    }
    if (MODIFIED_MIT_RE.test(combined)) return fail("MODIFIED_MIT_FORBIDDEN", `Artifact '${art.artifactName}' carries Modified-MIT / Devstral-2 restrictions.`);
    if (!(ALLOWED_SHIPPED_SPDX_IDS as readonly string[]).includes(art.spdxId)) {
      return fail("UNVERIFIED_SPDX_FORBIDDEN", `SPDX '${art.spdxId}' on '${art.artifactName}' is outside Apache-2.0/MIT/BSD.`);
    }
    const text = art.verbatimLicenseText.trim();
    const matchesStandardText =
      (art.spdxId === "Apache-2.0" && /Apache\s+License[\s\S]*Version\s+2\.0/iu.test(text)) ||
      (art.spdxId === "MIT" && /Permission\s+is\s+hereby\s+granted,\s+free\s+of\s+charge/iu.test(text)) ||
      ((art.spdxId === "BSD-2-Clause" || art.spdxId === "BSD-3-Clause") && /Redistribution\s+and\s+use\s+in\s+source\s+and\s+binary\s+forms/iu.test(text));
    if (!matchesStandardText) return fail("UNVERIFIED_SPDX_FORBIDDEN", `Verbatim LICENSE text on '${art.artifactName}' does not match canonical ${art.spdxId}.`);
  }
  return { ok: true, verifiedCount: artifacts.length };
}

const LEAKED_INTERNAL_PATH_RE = /(?:^|[\s"'`=:])(?:\/Volumes\/[^\s"'`]+|\/Users\/[^/\s"'`]+\/(?:git|\.t3\/worktrees)\/[^\s"'`]*)/u;

export interface PackagedRuntimeEntry { readonly path: string; readonly content: string; readonly syntaxValid?: boolean }

export function runFm77StandalonePackagerSelfTest(input: {
  readonly files: readonly PackagedRuntimeEntry[];
  readonly negativeControlSlaRejected: boolean;
}): { readonly ok: true; readonly scannedFiles: number } | ModelFactoryFailure<"EMPTY_BUNDLE" | "PACKAGER_SYNTAX_INVALID" | "DEV_OR_VOLUME_PATH_LEAK" | "NEGATIVE_CONTROL_SLA_ESCAPED"> {
  if (input.files.length === 0) return fail("EMPTY_BUNDLE", "Standalone runtime bundle contains zero files.");
  if (!input.negativeControlSlaRejected) return fail("NEGATIVE_CONTROL_SLA_ESCAPED", "Packager negative-control SLA violation was not rejected.");
  for (const file of input.files) {
    if (file.syntaxValid === false) return fail("PACKAGER_SYNTAX_INVALID", `Syntax check failed on '${file.path}'.`);
    if (file.path.endsWith(".json")) {
      try {
        JSON.parse(file.content);
      } catch {
        return fail("PACKAGER_SYNTAX_INVALID", `Malformed JSON in packaged file '${file.path}'.`);
      }
    }
    if (LEAKED_INTERNAL_PATH_RE.test(file.path) || LEAKED_INTERNAL_PATH_RE.test(file.content)) {
      return fail("DEV_OR_VOLUME_PATH_LEAK", `Internal dev-repo or /Volumes/ path leaked in '${file.path}'.`);
    }
  }
  return { ok: true, scannedFiles: input.files.length };
}
