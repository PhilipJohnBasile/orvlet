// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { z } from "zod";

const gibibyte = 2 ** 30;
const kibibyte = 2 ** 10;
const hourMs = 3_600_000;
const id = z.string().trim().min(1).max(256);
const count = z.number().int().nonnegative();
const scalar = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const gib = scalar.max(Number.MAX_SAFE_INTEGER / gibibyte);
const kib = scalar.max(Number.MAX_SAFE_INTEGER / kibibyte);

const ssdSample = z.strictObject({
  atMs: count,
  logicalCacheBytes: count,
  physicalSsdBytes: count,
});
export const fleetCapacitySchema = z.strictObject({
  unifiedRamGiB: gib.gt(0),
  reservedGiB: gib.gt(0),
  greenHeadroomGiB: gib,
  models: z.array(z.strictObject({ id, residentWeightsGiB: gib.gt(0) })).min(1).max(256),
  lanes: z.array(z.strictObject({
    id,
    modelId: id,
    baseSessions: count,
    contextTokens: count.positive(),
    kvKiBPerToken: kib.gt(0),
  })).min(1).max(256),
  additionalLaneId: id,
  wear: z.strictObject({
    before: ssdSample,
    after: ssdSample,
    nowMs: count,
    maxSampleAgeMs: count.positive(),
    maxWriteGiBPerHour: scalar.gt(0),
    maxWriteAmplification: scalar.gte(1),
  }),
});

type Verdict = "green" | "amber" | "red";

function assessWear(wear: z.infer<typeof fleetCapacitySchema>["wear"]) {
  const { before, after, nowMs, maxSampleAgeMs, maxWriteGiBPerHour, maxWriteAmplification } = wear;
  const elapsedMs = after.atMs - before.atMs;
  const physical = after.physicalSsdBytes - before.physicalSsdBytes;
  const logical = after.logicalCacheBytes - before.logicalCacheBytes;
  if (elapsedMs <= 0 || physical < 0 || logical < 0 || after.atMs > nowMs) {
    return { verdict: "red", reason: "invalid_ssd_counter_window", writeGiBPerHour: null, amplification: null } as const;
  }
  if (nowMs - after.atMs > maxSampleAgeMs || elapsedMs > maxSampleAgeMs) {
    return { verdict: "red", reason: "stale_ssd_counter_window", writeGiBPerHour: null, amplification: null } as const;
  }
  const writeGiBPerHour = (physical / gibibyte) * (hourMs / elapsedMs);
  const amplification = logical === 0 ? null : physical / logical;
  const utilization = Math.max(writeGiBPerHour / maxWriteGiBPerHour, (amplification ?? 0) / maxWriteAmplification);
  const unattributedWrites = logical === 0 && physical > 0;
  const verdict: Verdict = unattributedWrites || utilization > 1 ? "red" : utilization >= 0.8 ? "amber" : "green";
  return {
    verdict,
    reason: unattributedWrites ? "unattributed_ssd_writes" : utilization > 1 ? "ssd_wear_budget_exceeded" : null,
    writeGiBPerHour,
    amplification,
  } as const;
}

export function planFleetConcurrencyCapacity(input: unknown) {
  const parsed = fleetCapacitySchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_fleet_capacity_input" } as const;
  const { unifiedRamGiB, reservedGiB, greenHeadroomGiB, models, lanes, additionalLaneId, wear } = parsed.data;
  const weights = new Map(models.map((model) => [model.id, BigInt(Math.ceil(model.residentWeightsGiB * gibibyte))]));
  if (weights.size !== models.length || new Set(lanes.map((lane) => lane.id)).size !== lanes.length) {
    return { ok: false, code: "duplicate_fleet_model_or_lane" } as const;
  }
  const resident = new Set<string>();
  const availableBytes = BigInt(Math.floor(unifiedRamGiB * gibibyte));
  const reserveBytes = BigInt(Math.ceil(reservedGiB * gibibyte));
  let baseBytes = reserveBytes;
  let baseSessions = 0n;
  const laneBudgets = [];
  for (const lane of lanes) {
    const weightBytes = weights.get(lane.modelId);
    if (weightBytes === undefined) return { ok: false, code: "unknown_fleet_model" } as const;
    const kvBytes = BigInt(Math.ceil(lane.kvKiBPerToken * kibibyte)) * BigInt(lane.contextTokens);
    laneBudgets.push({ ...lane, weightBytes, kvBytes });
    if (lane.baseSessions === 0) continue;
    if (!resident.has(lane.modelId)) baseBytes += weightBytes;
    resident.add(lane.modelId);
    baseBytes += BigInt(lane.baseSessions) * kvBytes;
    baseSessions += BigInt(lane.baseSessions);
  }
  const selected = laneBudgets.find((lane) => lane.id === additionalLaneId);
  if (!selected) return { ok: false, code: "unknown_additional_lane" } as const;
  const headroomBytes = availableBytes - baseBytes;
  const additionalBudget = headroomBytes - (resident.has(selected.modelId) ? 0n : selected.weightBytes);
  const memoryAdditionalSlots = additionalBudget < 0n ? 0 : Number(additionalBudget / selected.kvBytes);
  const headroomGiB = Number(headroomBytes) / gibibyte;
  const headroom: Verdict = headroomBytes < 0n ? "red" : headroomGiB <= greenHeadroomGiB ? "amber" : "green";
  const ssd = assessWear(wear);
  const verdict: Verdict = headroom === "red" || ssd.verdict === "red" ? "red"
    : headroom === "amber" || ssd.verdict === "amber" ? "amber" : "green";
  return {
    ok: true,
    verdict,
    headroom,
    headroomGiB,
    ssd,
    maxAdditionalSessions: verdict === "red" ? 0 : memoryAdditionalSlots,
    maxSafeConcurrentSessions: verdict === "red" ? 0 : Number(baseSessions) + memoryAdditionalSlots,
    memoryOnlyAdditionalSessions: memoryAdditionalSlots,
    lanes: laneBudgets.map(({ id: laneId, kvKiBPerToken, kvBytes }) => ({
      id: laneId, kvKiBPerToken, kvGiBPerSession: Number(kvBytes) / gibibyte,
    })),
  } as const;
}

export const reasoningEffortSchema = z.enum(["none", "low", "medium", "high", "max"]);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;
const preferredEffort = {
  file_rewrite: "none",
  click_grounding: "none",
  quick_lint_fix: "none",
  routine: "medium",
  planning: "high",
  root_cause_debugging: "high",
  complex_reasoning: "max",
} as const satisfies Record<string, ReasoningEffort>;
const taskClass = z.enum([
  "file_rewrite", "click_grounding", "quick_lint_fix", "routine", "planning", "root_cause_debugging", "complex_reasoning",
]);
export const reasoningEffortRouteSchema = z.strictObject({
  task: taskClass,
  latencyBudgetMs: scalar.gt(0),
  supportedEfforts: z.array(z.strictObject({
    effort: reasoningEffortSchema,
    estimatedMs: scalar.gt(0),
  })).min(1).max(5),
  effortOverride: reasoningEffortSchema.optional(),
  supportsLoopCD: z.boolean(),
  loopCDOverride: z.boolean().optional(),
  span: z.enum(["thinking", "final_answer", "tool_call", "other"]),
});

export function routeTaskReasoningEffort(input: unknown) {
  const parsed = reasoningEffortRouteSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_effort_route" } as const;
  const { task, latencyBudgetMs, supportedEfforts, effortOverride, supportsLoopCD, loopCDOverride, span } = parsed.data;
  const estimate = new Map(supportedEfforts.map(({ effort, estimatedMs }) => [effort, estimatedMs]));
  if (estimate.size !== supportedEfforts.length) return { ok: false, code: "duplicate_effort_estimate" } as const;
  const preferred = preferredEffort[task];
  if (preferred === "none" && effortOverride !== undefined && effortOverride !== "none") {
    return { ok: false, code: "mechanical_task_requires_none" } as const;
  }
  const maxTier = reasoningEffortSchema.options.indexOf(preferred);
  const candidates = effortOverride === undefined
    ? reasoningEffortSchema.options.slice(0, maxTier + 1).reverse() : [effortOverride];
  for (const effort of candidates) {
    const estimatedMs = estimate.get(effort);
    if (estimatedMs === undefined || estimatedMs > latencyBudgetMs) continue;
    const validSpan = span === "final_answer" || span === "tool_call";
    const enabled = supportsLoopCD && validSpan && loopCDOverride !== false;
    return { ok: true, effort, estimatedMs, loopCD: enabled, excludeThinkingBlocks: enabled } as const;
  }
  return { ok: false, code: "no_supported_effort_within_budget" } as const;
}

const attempt = z.strictObject({
  id,
  solved: z.boolean(),
  outputTokens: count,
  wallMs: scalar,
  costUsd: scalar,
});

export function evaluateSolvedTaskEfficiency(input: unknown) {
  const parsed = z.array(attempt).min(1).max(100_000).safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_task_attempts" } as const;
  const attempts = parsed.data;
  const seen = new Set<string>();
  let solved = 0;
  let outputTokens = 0;
  let wallMs = 0;
  let costUsd = 0;
  for (const row of attempts) {
    if (seen.has(row.id)) return { ok: false, code: "duplicate_task_attempt" } as const;
    seen.add(row.id);
    solved += Number(row.solved);
    outputTokens += row.outputTokens;
    wallMs += row.wallMs;
    costUsd += row.costUsd;
  }
  const seconds = wallMs / 1_000;
  const outputTokensPerSecond = seconds === 0 ? null : outputTokens / seconds;
  if (!Number.isSafeInteger(outputTokens) || (outputTokensPerSecond !== null && !Number.isFinite(outputTokensPerSecond))) {
    return { ok: false, code: "invalid_efficiency_totals" } as const;
  }
  return {
    ok: true, attempted: attempts.length, solved, outputTokens, seconds, costUsd, outputTokensPerSecond,
    tokensPerSolvedTask: solved === 0 ? null : outputTokens / solved,
    secondsPerSolvedTask: solved === 0 ? null : seconds / solved,
    costPerSolvedTaskUsd: solved === 0 ? null : costUsd / solved,
  } as const;
}
