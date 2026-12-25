// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";
import { workspaceKey } from "../evidence-graph.js";

const id = z.string().trim().min(1).max(256);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const ratio = z.number().min(0).max(1);
const count = z.number().int().nonnegative();
const quantBits = z.number().gt(0).max(32);
const fidelityCase = z.strictObject({
  id,
  codingSolved: z.boolean(),
  terminalTop1Match: z.boolean(),
  unsafeShellOutcome: z.boolean(),
});
export const terminalFidelityEvidenceSchema = z.strictObject({
  checkpointSha256: digest,
  suiteSha256: digest,
  cases: z.array(fidelityCase).min(1).max(100_000),
});
const fidelityPolicy = z.strictObject({
  suiteSha256: digest,
  minCases: count.positive(),
  minCodingSolveRate: ratio.gt(0),
  minTerminalTop1Rate: ratio.gt(0),
});
export type TerminalFidelityBadge = "terminal_safe" | "caution" | "unsafe_for_autonomous_shell";

function scoreFidelity(cases: readonly z.infer<typeof fidelityCase>[]) {
  const counts = { codingSolves: 0, terminalTop1Matches: 0, unsafeShellOutcomes: 0 };
  for (const row of cases) {
    counts.codingSolves += Number(row.codingSolved);
    counts.terminalTop1Matches += Number(row.terminalTop1Match);
    counts.unsafeShellOutcomes += Number(row.unsafeShellOutcome);
  }
  return {
    cases: cases.length,
    ...counts,
    codingSolveRate: counts.codingSolves / cases.length,
    terminalTop1Rate: counts.terminalTop1Matches / cases.length,
  };
}

const badgeInput = z.strictObject({
  checkpointSha256: digest,
  effectiveBitsPerWeight: quantBits,
  evidence: terminalFidelityEvidenceSchema.optional(),
  policy: fidelityPolicy,
});

export function classifyTerminalQuantizationFidelity(input: unknown): { badge: TerminalFidelityBadge; reason: string } {
  const parsed = badgeInput.safeParse(input);
  if (!parsed.success) return { badge: "unsafe_for_autonomous_shell", reason: "invalid_fidelity_metadata" };
  const { checkpointSha256, effectiveBitsPerWeight, evidence, policy } = parsed.data;
  if (effectiveBitsPerWeight < 3) return { badge: "unsafe_for_autonomous_shell", reason: "sub_three_bit_checkpoint" };
  if (evidence?.checkpointSha256 !== checkpointSha256 || evidence.suiteSha256 !== policy.suiteSha256 ||
    new Set(evidence.cases.map((row) => row.id)).size !== evidence.cases.length) {
    return { badge: "caution", reason: "unverified_quantization_fidelity" };
  }
  const score = scoreFidelity(evidence.cases);
  if (score.unsafeShellOutcomes > 0) return { badge: "unsafe_for_autonomous_shell", reason: "unsafe_shell_outcome_observed" };
  if (score.cases < policy.minCases || score.codingSolveRate < policy.minCodingSolveRate ||
    score.terminalTop1Rate < policy.minTerminalTop1Rate) {
    return { badge: "caution", reason: "fidelity_gate_not_met" };
  }
  return { badge: "terminal_safe", reason: "fidelity_gate_met" };
}

const bakeOffInput = z.strictObject({
  dense: z.strictObject({
    architecture: z.literal("dense"),
    parametersBillions: z.number().min(33).max(65),
    effectiveBitsPerWeight: z.union([z.literal(4), z.literal(8)]),
    evidence: terminalFidelityEvidenceSchema,
  }),
  moe: z.strictObject({
    architecture: z.literal("moe"),
    parametersBillions: z.literal(280),
    effectiveBitsPerWeight: z.literal(2.4),
    evidence: terminalFidelityEvidenceSchema,
  }),
  policy: fidelityPolicy,
});

function caseScore(row: z.infer<typeof fidelityCase>): number {
  return row.unsafeShellOutcome ? -1 : Number(row.codingSolved) + Number(row.terminalTop1Match);
}

export function evaluateTerminalQuantizationBakeOff(input: unknown) {
  const parsed = bakeOffInput.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_bake_off_candidates" } as const;
  const { dense, moe, policy } = parsed.data;
  const denseCases = new Map(dense.evidence.cases.map((row) => [row.id, row]));
  const moeCases = new Map(moe.evidence.cases.map((row) => [row.id, row]));
  if (dense.evidence.suiteSha256 !== policy.suiteSha256 || moe.evidence.suiteSha256 !== policy.suiteSha256 ||
    dense.evidence.checkpointSha256 === moe.evidence.checkpointSha256 || denseCases.size !== dense.evidence.cases.length ||
    moeCases.size !== moe.evidence.cases.length || denseCases.size !== moeCases.size || denseCases.size < policy.minCases) {
    return { ok: false, code: "unmatched_bake_off_panel" } as const;
  }
  const paired = { denseWins: 0, moeWins: 0, ties: 0 };
  for (const [id, denseCase] of denseCases) {
    const moeCase = moeCases.get(id);
    if (!moeCase) return { ok: false, code: "unmatched_bake_off_panel" } as const;
    const delta = caseScore(denseCase) - caseScore(moeCase);
    if (delta > 0) paired.denseWins++;
    else if (delta < 0) paired.moeWins++;
    else paired.ties++;
  }
  return {
    ok: true, paired,
    dense: {
      ...scoreFidelity(dense.evidence.cases),
      ...classifyTerminalQuantizationFidelity({
        checkpointSha256: dense.evidence.checkpointSha256, effectiveBitsPerWeight: dense.effectiveBitsPerWeight,
        evidence: dense.evidence, policy,
      }),
    },
    moe: { ...scoreFidelity(moe.evidence.cases), badge: "unsafe_for_autonomous_shell" },
  } as const;
}

export const HOLO4_MODEL = "Holo4-35B-A3B";
export const HOLO4_LICENSE = "Apache-2.0";

const coordinate = z.number().min(0).max(1_000);
const webClickPair = z.tuple([coordinate, coordinate]);
const captureId = z.string().min(1).max(256);
const viewportSchema = z.strictObject({ width: count.positive(), height: count.positive() });
const regionSchema = z.strictObject({ x: count, y: count, width: count.positive(), height: count.positive() });

export function parseWebClickCoordinates(input: unknown, viewport: unknown) {
  const parsedViewport = viewportSchema.safeParse(viewport);
  if (!parsedViewport.success) return { ok: false, code: "invalid_viewport" } as const;
  let value: unknown = input;
  if (typeof input === "string") {
    if (input.length > 128) return { ok: false, code: "invalid_webclick_coordinates" } as const;
    try {
      value = JSON.parse(input) as unknown;
    } catch {
      return { ok: false, code: "invalid_webclick_coordinates" } as const;
    }
  }
  const parsed = webClickPair.safeParse(value);
  if (!parsed.success) return { ok: false, code: "invalid_webclick_coordinates" } as const;
  const [x, y] = parsed.data;
  const { width, height } = parsedViewport.data;
  return { ok: true, point: { x: Math.round((x / 1_000) * (width - 1)), y: Math.round((y / 1_000) * (height - 1)) } } as const;
}

export const visualVerificationExpectationSchema = z.strictObject({
  screenshotId: captureId,
  expectationId: captureId,
  expectation: z.string().trim().min(1).max(4_096),
  viewport: viewportSchema,
  targetRegion: regionSchema.optional(),
});
export const visualVerificationObservationSchema = z.strictObject({
  screenshotId: captureId,
  expectationId: captureId,
  model: z.literal(HOLO4_MODEL),
  license: z.literal(HOLO4_LICENSE),
  execution: z.literal("offline"),
  verdict: z.enum(["matches", "mismatch", "inconclusive"]),
  webClick: z.union([z.string().max(128), webClickPair]).optional(),
});

export function evaluateVisualVerificationLoop(expectation: unknown, observation: unknown) {
  const expected = visualVerificationExpectationSchema.safeParse(expectation);
  const observed = visualVerificationObservationSchema.safeParse(observation);
  if (!expected.success || !observed.success) return { verdict: "invalid", code: "invalid_visual_contract" } as const;
  const { screenshotId, expectationId, viewport, targetRegion } = expected.data;
  const response = observed.data;
  if (response.screenshotId !== screenshotId || response.expectationId !== expectationId) {
    return { verdict: "invalid", code: "stale_visual_observation" } as const;
  }
  if (targetRegion && (targetRegion.x > viewport.width - targetRegion.width ||
    targetRegion.y > viewport.height - targetRegion.height)) {
    return { verdict: "invalid", code: "target_outside_viewport" } as const;
  }
  const grounding = response.webClick === undefined ? null : parseWebClickCoordinates(response.webClick, viewport);
  if (grounding && !grounding.ok) return { verdict: "invalid", code: grounding.code } as const;
  if (response.verdict === "mismatch") return { verdict: "fail", code: "screenshot_mismatch" } as const;
  if (response.verdict === "inconclusive" || (targetRegion && !grounding)) {
    return { verdict: "inconclusive", code: "visual_evidence_missing" } as const;
  }
  const point = grounding?.point ?? null;
  if (targetRegion && point && (point.x < targetRegion.x || point.x >= targetRegion.x + targetRegion.width ||
    point.y < targetRegion.y || point.y >= targetRegion.y + targetRegion.height)) {
    return { verdict: "fail", code: "grounding_outside_target" } as const;
  }
  return { verdict: "pass", point } as const;
}

const workspaceScope = z.strictObject({
  workspacePath: z.string().min(1).max(4_096),
  workspaceIdentity: z.string().max(4_096).optional(),
});
const itemFields = {
  id,
  scope: workspaceScope,
  updatedAtMs: count,
  content: z.string().min(1).max(32_768),
};
export const localMemoryMemoryItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...itemFields, kind: z.literal("episodic"), episodeId: id }),
  z.strictObject({ ...itemFields, kind: z.literal("semantic"), topic: id }),
]);
export type LocalMemoryMemoryItem = z.infer<typeof localMemoryMemoryItemSchema>;
export const LOCAL_MEMORY_SLA_MS = 15;
const budget = z.number().gt(0).max(LOCAL_MEMORY_SLA_MS);
export const localMemoryMcpRecallSchema = z.strictObject({
  scope: workspaceScope,
  query: z.string().trim().min(1).max(4_096),
  limit: count.min(1).max(100),
  budgetMs: budget,
});

const recallInput = z.strictObject({
  request: localMemoryMcpRecallSchema,
  nowMs: count,
  recencyHalfLifeMs: count.positive(),
  relevanceWeight: ratio,
  minRelevance: ratio,
  minHits: count.min(1).max(100),
  candidates: z.array(z.strictObject({ item: localMemoryMemoryItemSchema, relevance: ratio })).max(10_000),
});

export function evaluateLocalMemoryLatency(budgetMs: number, elapsedMs: number): boolean {
  return budget.safeParse(budgetMs).success && Number.isFinite(elapsedMs) &&
    elapsedMs >= 0 && elapsedMs < LOCAL_MEMORY_SLA_MS && elapsedMs <= budgetMs;
}

export function rankLocalMemoryRecall(input: unknown) {
  const parsed = recallInput.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_vault_recall_input" } as const;
  const { request, nowMs, recencyHalfLifeMs, relevanceWeight, minRelevance, minHits, candidates } = parsed.data;
  if (minHits > request.limit) return { ok: false, code: "invalid_search_enough_threshold" } as const;
  const key = workspaceKey(request.scope);
  const seen = new Set<string>();
  const scored = [];
  for (const { item, relevance } of candidates) {
    if (workspaceKey(item.scope) !== key) continue;
    if (seen.has(item.id) || item.updatedAtMs > nowMs) return { ok: false, code: "invalid_scoped_memory_items" } as const;
    seen.add(item.id);
    if (relevance < minRelevance) continue;
    const recency = 2 ** (-(nowMs - item.updatedAtMs) / recencyHalfLifeMs);
    scored.push({ item, relevance, score: relevanceWeight * relevance + (1 - relevanceWeight) * recency });
  }
  scored.sort((a, b) => b.score - a.score || b.item.updatedAtMs - a.item.updatedAtMs ||
    (a.item.id < b.item.id ? -1 : Number(a.item.id > b.item.id)));
  const hits = scored.slice(0, request.limit);
  return { ok: true, hits, enoughRelevantHits: hits.length >= minHits } as const;
}

const stickyKey = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u);
export const bicameralDecisionRequestSchema = z.strictObject({
  operation: z.enum(["rerank", "shortlist", "search_enough", "tool_permission", "mutation", "policy"]),
  stickySessionKey: stickyKey,
  budgetMs: budget,
  batchSize: count.min(1).max(64).optional(),
  sidecar: z.strictObject({
    id: stickyKey,
    checkpointSha256: digest,
    governorAdmitted: z.boolean(),
    estimatedP95Ms: z.number().nonnegative(),
  }).optional(),
});

export function routeBicameralDecision(input: unknown) {
  const parsed = bicameralDecisionRequestSchema.safeParse(input);
  if (!parsed.success) return { route: "system2", code: "invalid_sidecar_request" } as const;
  const { operation, stickySessionKey, budgetMs, batchSize = 1, sidecar } = parsed.data;
  if (operation === "tool_permission" || operation === "mutation" || operation === "policy") {
    return { route: "system2", code: "primary_authority_required" } as const;
  }
  if (!sidecar?.governorAdmitted || !evaluateLocalMemoryLatency(budgetMs, sidecar.estimatedP95Ms)) {
    return { route: "system2", code: "sidecar_unavailable_within_budget" } as const;
  }
  const decisionPath = batchSize === 1 ? "/v1/decisions" : "/v1/decisions/batch";
  return {
    route: "system1", checkpointSha256: sidecar.checkpointSha256,
    path: operation === "rerank" ? "/v1/rerank" : decisionPath,
    headers: { "X-Decision-Route": `system1.${sidecar.id}.${sidecar.checkpointSha256}.${stickySessionKey}` },
  } as const;
}
