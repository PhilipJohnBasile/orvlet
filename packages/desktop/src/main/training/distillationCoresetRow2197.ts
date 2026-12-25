// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { createHash } from "node:crypto";

/**
 * Coreset selection for quantization recovery (ledger row 2197,
 * specs/orvlet-engine-distillation-coreset-row-2197.md).
 *
 * The selected set is a deterministic, de-duplicated, source-capped sample of pre-generated
 * teacher responses. It is a building block for distilling a 4-bit student from a 16-bit teacher;
 * the Model Lab recovery run, its held-out score and the comparison with quantization-aware training
 * are not implemented here, so the row stays PARTIAL.
 */

export type CoresetCandidate = {
  id: string;
  prompt: string;
  completion: string;
  source: string;
  /** Optional difficulty in [0, 1]; when present it spreads the sample across four buckets. */
  difficulty?: number;
};

export type CoresetPolicy = {
  maximumSamples: number;
  perSourceLimit: number;
  /** Prompts (already used by held-out evaluation) excluded after normalisation. */
  holdOutPrompts?: string[];
  /** Stable hash seed; the same candidates, policy and seed always select the same set. */
  seed?: string;
};

export type CoresetExclusion = { id: string; reason: "empty" | "duplicate-prompt" | "hold-out" | "source-cap" | "sample-cap" };

export type CoresetSelection = {
  selected: CoresetCandidate[];
  excluded: CoresetExclusion[];
  digest: string;
  sources: Record<string, number>;
  buckets: [number, number, number, number];
};

const normalise = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
const hash = (seed: string, candidate: CoresetCandidate) =>
  createHash("sha256").update(`${seed}\n${candidate.id}\n${normalise(candidate.prompt)}`).digest("hex");

export function selectCoreset(candidates: CoresetCandidate[], policy: CoresetPolicy): CoresetSelection {
  if (!Number.isInteger(policy.maximumSamples) || policy.maximumSamples <= 0
    || !Number.isInteger(policy.perSourceLimit) || policy.perSourceLimit <= 0) {
    throw new Error("Coreset limits must be positive integers.");
  }
  const holdOut = new Set((policy.holdOutPrompts ?? []).map(normalise));
  const seen = new Set<string>();
  const excluded: CoresetExclusion[] = [];
  const eligible: CoresetCandidate[] = [];
  for (const candidate of candidates) {
    const prompt = normalise(candidate.prompt);
    if (!candidate.id || !prompt || !candidate.completion.trim()) {
      excluded.push({ id: candidate.id, reason: "empty" });
    } else if (holdOut.has(prompt)) {
      excluded.push({ id: candidate.id, reason: "hold-out" });
    } else if (seen.has(prompt)) {
      excluded.push({ id: candidate.id, reason: "duplicate-prompt" });
    } else {
      seen.add(prompt);
      eligible.push(candidate);
    }
  }
  const seed = policy.seed ?? "orvlet-coreset-v1";
  const ordered = [...eligible].sort((a, b) => hash(seed, a).localeCompare(hash(seed, b)) || a.id.localeCompare(b.id));
  const bySource = new Map<string, CoresetCandidate[]>();
  for (const candidate of ordered) {
    const list = bySource.get(candidate.source) ?? [];
    list.push(candidate);
    bySource.set(candidate.source, list);
  }
  const selected: CoresetCandidate[] = [];
  const sources: Record<string, number> = {};
  const buckets: [number, number, number, number] = [0, 0, 0, 0];
  const sourceNames = [...bySource.keys()].sort();
  let progress = true;
  while (selected.length < policy.maximumSamples && progress) {
    progress = false;
    for (const source of sourceNames) {
      if (selected.length >= policy.maximumSamples) break;
      const list = bySource.get(source)!;
      const count = sources[source] ?? 0;
      if (count >= policy.perSourceLimit) continue;
      const candidate = list.shift();
      if (!candidate) continue;
      progress = true;
      selected.push(candidate);
      sources[source] = count + 1;
      if (candidate.difficulty !== undefined && Number.isFinite(candidate.difficulty)) {
        const bucket = Math.min(3, Math.max(0, Math.floor(candidate.difficulty * 4)));
        buckets[bucket] = (buckets[bucket] ?? 0) + 1;
      }
    }
  }
  for (const list of bySource.values()) {
    for (const candidate of list) {
      const count = sources[candidate.source] ?? 0;
      excluded.push({ id: candidate.id, reason: count >= policy.perSourceLimit ? "source-cap" : "sample-cap" });
    }
  }
  const digest = createHash("sha256").update(selected.map((candidate) => candidate.id).sort().join("\n")).digest("hex");
  return { selected, excluded, digest, sources, buckets };
}

export type RecoveryEvidence = {
  teacher: { id: string; score: number };
  recovered: { id: string; score: number; steps: number };
  qat: { id: string; score: number; steps: number };
  /** The `digest` of the coreset the recovery run consumed. */
  coresetDigest: string;
  heldOut: { samples: number; digest: string };
};

export type RecoveryVerdict = {
  withinTeacherGap: boolean;
  fewerStepsThanQAT: boolean;
  passes: boolean;
  /** Teacher score minus recovered score, in points; negative means the student is ahead. */
  teacherGap: number;
  /** Recovered steps over QAT steps; below 1 means recovery needed fewer steps. */
  stepRatio: number;
  /** Binds the coreset, held-out set and all three results. */
  attestationDigest: string;
  problems: string[];
};

const isPercent = (value: number) => Number.isFinite(value) && value >= 0 && value <= 100;
const isDigest = (value: string) => /^[0-9a-f]{64}$/u.test(value);
const isPositiveInteger = (value: number) => Number.isInteger(value) && value > 0;

/**
 * Adjudicates a 4-bit recovery report against the row's two claims (row 2197,
 * specs/orvlet-engine-distillation-coreset-row-2197.md): the recovered held-out score is within one
 * point of the 16-bit teacher, and recovery used fewer steps than the quantization-aware-training
 * baseline. Scores are percentages on a 0-100 scale. This function decides the gates; it does not
 * train, quantize or evaluate a model, so the row stays PARTIAL until a real run supplies evidence.
 */
export function adjudicateRecovery(evidence: RecoveryEvidence): RecoveryVerdict {
  const { teacher, recovered, qat, coresetDigest, heldOut } = evidence;
  for (const [label, result] of [["teacher", teacher], ["recovered", recovered], ["qat", qat]] as const) {
    if (!result.id.trim()) throw new Error(`The ${label} result has no model id.`);
    if (!isPercent(result.score)) throw new Error(`The ${label} held-out score must be a percentage in [0, 100].`);
  }
  if (!isPositiveInteger(recovered.steps) || !isPositiveInteger(qat.steps)) {
    throw new Error("Recovered and QAT step counts must be positive integers.");
  }
  if (!isDigest(coresetDigest) || !isDigest(heldOut.digest)) {
    throw new Error("The coreset and held-out digests must be 64-hex SHA-256 values.");
  }
  if (!isPositiveInteger(heldOut.samples)) throw new Error("The held-out sample count must be a positive integer.");
  if (teacher.id === recovered.id) throw new Error("The teacher and the recovered checkpoint must be different artifacts.");

  const teacherGap = teacher.score - recovered.score;
  const withinTeacherGap = teacherGap <= 1;
  const stepRatio = recovered.steps / qat.steps;
  const fewerStepsThanQAT = recovered.steps < qat.steps;
  const problems: string[] = [];
  if (!withinTeacherGap) problems.push(`The recovered held-out score is ${teacherGap.toFixed(2)} points below the teacher; the limit is 1.`);
  if (!fewerStepsThanQAT) problems.push(`Recovery used ${recovered.steps} steps and QAT ${qat.steps}; recovery must use fewer.`);
  const attestationDigest = createHash("sha256").update(JSON.stringify({
    format: "orvlet.quantization-recovery-attestation",
    version: 1,
    coresetDigest,
    heldOut,
    teacher,
    recovered,
    qat,
  })).digest("hex");
  return { withinTeacherGap, fewerStepsThanQAT, passes: problems.length === 0, teacherGap, stepRatio, attestationDigest, problems };
}
