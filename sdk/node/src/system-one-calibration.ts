// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import {
  decodeSystemOneResult,
  encodeSystemOneRequest,
  OrvletSystemOneError,
  type SystemOneQuestion,
  type SystemOneRequest,
  type SystemOneQuestions,
  type SystemOneComputePrecision,
} from "./system-one.js";

import {
  metrics,
  transformed,
  type CalibrationRow as Row,
  type DecisionCalibrationMetrics,
} from "./system-one-calibration-metrics.js";
export type {
  DecisionCalibrationMetrics,
  DecisionReliabilityBin,
} from "./system-one-calibration-metrics.js";

export interface DecisionCalibrationBinding {
  model: string;
  modelRevision: string;
  taskRevision: string;
  questionType: SystemOneQuestion["type"];
  labels: string[];
  criteriaRevision: string;
  promptRevision: "orvlet-systemone-labels-v1";
  computePrecision: SystemOneComputePrecision;
}
export interface DecisionLabelSource {
  authority: "owned" | "licensed";
  reference: string;
  reviewer: string;
  license?: string;
}
export interface LabelledDecisionExample {
  request: SystemOneRequest<SystemOneQuestions>;
  questionId: string;
  response: unknown;
  goldLabel: string;
}
export interface DecisionCalibrationArtifact {
  schema: "orvlet-decision-calibration-v1";
  binding: DecisionCalibrationBinding;
  source: DecisionLabelSource;
  temperature: number;
  splits: {
    calibration: { count: number; sha256: string };
    evaluation: { count: number; sha256: string };
  };
  heldOut: { raw: DecisionCalibrationMetrics; calibrated: DecisionCalibrationMetrics };
  sha256: string;
}
const fail = (message: string): never => {
  throw new OrvletSystemOneError("invalid_calibration", message);
};
const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const hashPattern = /^[a-f0-9]{64}$/u;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? fail("Calibration data must be JSON.");
}
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function bindingValid(v: DecisionCalibrationBinding) {
  if (
    !v ||
    typeof v.model !== "string" ||
    !v.model.trim() ||
    v.model.length > 2048 ||
    !hashPattern.test(v.modelRevision) ||
    !hashPattern.test(v.taskRevision) ||
    !hashPattern.test(v.criteriaRevision) ||
    !["choice", "noul", "score"].includes(v.questionType) ||
    !Array.isArray(v.labels) ||
    v.labels.length < 2 ||
    v.labels.length > 26 ||
    new Set(v.labels).size !== v.labels.length ||
    v.labels.some((k) => typeof k !== "string" || !k.trim()) ||
    v.promptRevision !== "orvlet-systemone-labels-v1" ||
    !["mlx_float32_floating_parameters", "gguf_native"].includes(v.computePrecision)
  )
    fail("Invalid model/task calibration binding.");
  if (v.questionType === "noul" && canonical(v.labels) !== canonical(["false", "true"]))
    fail("Yes/no calibration requires false/true order.");
  if (v.questionType === "score" && v.labels.some((k, i) => k !== String(i)))
    fail("Score calibration requires zero-based criterion order.");
}
function normalize(v: unknown): unknown {
  if (typeof v === "string") return v.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (Array.isArray(v)) return v.map(normalize);
  if (isRecord(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x)]));
  return v;
}
function jsonSnapshot<T>(value: T, maxBytes = 256 * 1024): T {
  let body: string;
  try {
    body = JSON.stringify(value);
  } catch {
    return fail("Calibration data must be serializable JSON.");
  }
  if (!body || new TextEncoder().encode(body).length > maxBytes)
    fail("Calibration JSON exceeds its byte limit.");
  const snapshot = JSON.parse(body) as T;
  const visit = (v: unknown, depth: number): void => {
    if (depth > 64) fail("Calibration JSON nesting exceeds 64 levels.");
    if (Array.isArray(v) || isRecord(v))
      for (const child of Object.values(v)) visit(child, depth + 1);
  };
  visit(snapshot, 0);
  return snapshot;
}
export function systemOneTaskHash(q: SystemOneQuestion): string {
  const wire = jsonSnapshot(q, 64 * 1024);
  return hash({ questionType: wire.type, instructions: wire.instructions });
}
function criteriaContent(q: SystemOneQuestion) {
  return q.type === "choice"
    ? Object.entries(q.criteria)
    : q.type === "score"
      ? q.criteria
      : [q.criteria?.false ?? "No", q.criteria?.true ?? "Yes"];
}
export function systemOneCriteriaHash(q: SystemOneQuestion): string {
  return hash({ type: q.type, criteria: criteriaContent(q) });
}
function sourceValid(source: DecisionLabelSource) {
  if (
    !source ||
    !["owned", "licensed"].includes(source.authority) ||
    typeof source.reference !== "string" ||
    !source.reference.trim() ||
    source.reference.length > 4096 ||
    typeof source.reviewer !== "string" ||
    !source.reviewer.trim() ||
    source.reviewer.length > 256 ||
    (source.authority === "licensed" &&
      (typeof source.license !== "string" || !source.license.trim() || source.license.length > 256))
  )
    fail("Declare the reviewed label source.");
}
function row(example: LabelledDecisionExample, binding: DecisionCalibrationBinding): Row {
  const wireRequest = JSON.parse(
    encodeSystemOneRequest(example.request),
  ) as SystemOneRequest<SystemOneQuestions>;
  const result = decodeSystemOneResult(jsonSnapshot(example.response), wireRequest);
  const q = wireRequest.questions[example.questionId];
  if (
    !q ||
    wireRequest.model !== binding.model ||
    result.model !== binding.model ||
    q.type !== binding.questionType ||
    result.orvlet?.method !== "batched_candidate_logits" ||
    result.orvlet.prompt_revision !== binding.promptRevision ||
    result.orvlet.compute_precision !== binding.computePrecision
  )
    fail("Example does not match its model/task scoring binding.");
  const labels =
    q.type === "choice"
      ? Object.keys(q.criteria)
      : q.type === "noul"
        ? ["false", "true"]
        : q.criteria.map((_, i) => String(i));
  if (canonical(labels) !== canonical(binding.labels))
    fail("Example labels differ from the bound ordered labels.");
  const answer = result.answers[example.questionId]!;
  const probabilities =
    answer.type === "noul"
      ? [1 - answer.noul, answer.noul]
      : labels.map((k) => answer.probabilities[k]!);
  const gold = labels.indexOf(example.goldLabel);
  if (gold < 0) fail("Gold label is outside the permitted set.");
  // Criteria order is meaningful; include it explicitly rather than sorting it as a map.
  if (systemOneTaskHash(q) !== binding.taskRevision)
    fail("Question instructions differ from the bound task revision.");
  const criteria = criteriaContent(q);
  if (systemOneCriteriaHash(q) !== binding.criteriaRevision)
    fail("Question criteria differ from the bound revision.");
  const inputHash = hash(
    normalize({
      model: binding.model,
      state: wireRequest.state,
      instructions: q.instructions,
      criteria,
    }),
  );
  return {
    inputHash,
    sampleHash: hash({
      inputHash,
      questionId: example.questionId,
      request: wireRequest,
      response: result,
      goldLabel: example.goldLabel,
    }),
    probabilities,
    gold,
  };
}
export function fitDecisionCalibration(input: {
  binding: DecisionCalibrationBinding;
  source: DecisionLabelSource;
  calibration: LabelledDecisionExample[];
  evaluation: LabelledDecisionExample[];
}): DecisionCalibrationArtifact {
  const binding = jsonSnapshot(input.binding);
  bindingValid(binding);
  const source = jsonSnapshot(input.source);
  sourceValid(source);
  if (
    !Array.isArray(input.calibration) ||
    !Array.isArray(input.evaluation) ||
    input.calibration.length < 10 ||
    input.evaluation.length < 10 ||
    input.calibration.length + input.evaluation.length > 5_000
  )
    fail("Provide bounded, separate calibration/evaluation splits of at least ten examples each.");
  const calibration = input.calibration.map((e) => row(e, binding)),
    evaluation = input.evaluation.map((e) => row(e, binding));
  const hashes = [...calibration, ...evaluation].map((r) => r.inputHash);
  if (new Set(hashes).size !== hashes.length)
    fail("Duplicate normalized inputs leak within or across calibration/evaluation splits.");
  const loss = (logT: number) => metrics(calibration, Math.exp(logT)).logLoss;
  let lo = -4,
    hi = 4;
  const ratio = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 64; i++) {
    const a = hi - ratio * (hi - lo),
      b = lo + ratio * (hi - lo);
    if (loss(a) < loss(b)) hi = b;
    else lo = a;
  }
  const temperature = Math.exp((lo + hi) / 2);
  const payload: Omit<DecisionCalibrationArtifact, "sha256"> = {
    schema: "orvlet-decision-calibration-v1",
    binding: structuredClone(binding),
    source: structuredClone(source),
    temperature,
    splits: {
      calibration: {
        count: calibration.length,
        sha256: hash(calibration.map((r) => r.sampleHash)),
      },
      evaluation: { count: evaluation.length, sha256: hash(evaluation.map((r) => r.sampleHash)) },
    },
    heldOut: { raw: metrics(evaluation, 1), calibrated: metrics(evaluation, temperature) },
  };
  return { ...payload, sha256: hash(payload) };
}

export function verifyDecisionCalibration(input: DecisionCalibrationArtifact): void {
  const artifact = jsonSnapshot(input);
  if (
    !artifact ||
    artifact.schema !== "orvlet-decision-calibration-v1" ||
    !hashPattern.test(artifact.sha256)
  )
    fail("Invalid calibration artifact.");
  bindingValid(artifact.binding);
  sourceValid(artifact.source);
  const { sha256, ...payload } = artifact;
  if (
    !Number.isFinite(artifact.temperature) ||
    artifact.temperature < Math.exp(-4) ||
    artifact.temperature > Math.exp(4) ||
    hash(payload) !== sha256
  )
    fail("Calibration artifact content/hash mismatch.");
  for (const split of [artifact.splits?.calibration, artifact.splits?.evaluation])
    if (
      !split ||
      !Number.isSafeInteger(split.count) ||
      split.count < 10 ||
      !hashPattern.test(split.sha256)
    )
      fail("Invalid calibration split receipt.");
  for (const m of [artifact.heldOut?.raw, artifact.heldOut?.calibrated]) {
    if (
      !m ||
      m.count !== artifact.splits.evaluation.count ||
      ![m.brier, m.logLoss, m.accuracy, m.expectedCalibrationError].every(Number.isFinite) ||
      m.brier < 0 ||
      m.brier > 2 + 1e-10 ||
      m.logLoss < 0 ||
      m.accuracy < 0 ||
      m.accuracy > 1 ||
      m.expectedCalibrationError < 0 ||
      m.expectedCalibrationError > 1 ||
      !Array.isArray(m.reliability) ||
      m.reliability.length !== 10
    )
      fail("Invalid held-out calibration metrics.");
    let count = 0,
      correct = 0,
      ece = 0;
    m.reliability.forEach((bin, i) => {
      if (
        !bin ||
        bin.lower !== i / 10 ||
        bin.upper !== (i + 1) / 10 ||
        !Number.isSafeInteger(bin.count) ||
        bin.count < 0
      )
        fail("Invalid reliability bin.");
      count += bin.count;
      if (!bin.count) {
        if (bin.meanProbability !== null || bin.accuracy !== null)
          fail("Empty bins must remain explicit.");
      } else {
        if (
          typeof bin.meanProbability !== "number" ||
          !Number.isFinite(bin.meanProbability) ||
          bin.meanProbability < bin.lower - 1e-12 ||
          bin.meanProbability > bin.upper + 1e-12 ||
          typeof bin.accuracy !== "number" ||
          !Number.isFinite(bin.accuracy) ||
          bin.accuracy < 0 ||
          bin.accuracy > 1
        )
          fail("Invalid populated reliability bin.");
        correct += bin.count * bin.accuracy!;
        ece += (bin.count / m.count) * Math.abs(bin.meanProbability! - bin.accuracy!);
      }
    });
    if (
      count !== m.count ||
      Math.abs(correct / m.count - m.accuracy) > 1e-10 ||
      Math.abs(ece - m.expectedCalibrationError) > 1e-10
    )
      fail("Inconsistent reliability metrics.");
  }
}
export function applyDecisionCalibration(input: {
  artifact: DecisionCalibrationArtifact;
  binding: DecisionCalibrationBinding;
  request: SystemOneRequest<SystemOneQuestions>;
  questionId: string;
  response: unknown;
  minimumProbability: number;
}) {
  const artifact = jsonSnapshot(input.artifact),
    binding = jsonSnapshot(input.binding);
  verifyDecisionCalibration(artifact);
  bindingValid(binding);
  if (hash(binding) !== hash(artifact.binding))
    fail("Calibration binding changed; review a new artifact.");
  if (
    !Number.isFinite(input.minimumProbability) ||
    input.minimumProbability < 0 ||
    input.minimumProbability > 1
  )
    fail("Choose a review probability threshold in [0,1].");
  const r = row({ ...input, goldLabel: binding.labels[0]! }, binding);
  const ps = transformed(r.probabilities, artifact.temperature),
    best = ps.indexOf(Math.max(...ps)),
    probability = ps[best]!;
  return {
    artifactSha256: artifact.sha256,
    calibration: "temperature_scaling" as const,
    probabilities: Object.fromEntries(binding.labels.map((k, i) => [k, ps[i]!])),
    choice: binding.labels[best]!,
    winningProbability: probability,
    ...(binding.questionType === "noul" ? { noul: ps[1]! } : {}),
    ...(binding.questionType === "score"
      ? { score: ps.reduce((sum, p, i) => sum + i * p, 0) }
      : {}),
    disposition:
      probability < input.minimumProbability ? ("review" as const) : ("accepted" as const),
    minimumProbability: input.minimumProbability,
  };
}
