// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU Tier-2 Rust Retriever paired bake-off harness (#3329, specs/tier2-agent-code-localization.md).
// Compares `orvlet-agent-locator` (`hybrid_graph` and `bm25_symbol_baseline`) against `ICodeMapService`
// (`action: "search"`) with SHA-256 provenance digests under Council #10C promotion thresholds.
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ICodeMapService } from "../code-map/codeMap.js";
import {
  TIER2_LOCATOR_P95_BUDGET_MS,
  type INativeRetrievalBridgeService,
  type RetrievalWorkspaceScope,
  type Tier2HoldoutCase,
  type Tier2HoldoutReport,
} from "./nativeRetrievalBridgeService.js";

export const TIER2_BAKEOFF_SCHEMA_VERSION = "orvlet_tier2_bakeoff_v1";

export interface Tier2BakeoffCaseSpec extends RetrievalWorkspaceScope {
  readonly caseId: string;
  readonly repoId: string;
  readonly indexPath: string;
  readonly schemaVersion?: string;
  readonly query: string;
  readonly relevantPaths: readonly string[];
  readonly limit?: number;
}

export type Tier2BakeoffArm = "hybrid_graph" | "bm25_symbol_baseline" | "code_map";

export interface Tier2BakeoffArmMetrics {
  readonly arm: Tier2BakeoffArm;
  readonly mrr: number;
  readonly precisionAt5: number;
  readonly rawPrecisionAt5: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  readonly withinLatencyBudget: boolean;
}

export interface Tier2BakeoffCaseReceipt {
  readonly caseId: string;
  readonly repoId: string;
  readonly querySha256: string;
  readonly relevantPaths: readonly string[];
  readonly hybridRankedPaths: readonly string[];
  readonly bm25RankedPaths: readonly string[];
  readonly codeMapRankedPaths: readonly string[];
  readonly hybridElapsedMs: number;
  readonly bm25ElapsedMs: number;
  readonly codeMapElapsedMs: number;
  readonly rankingsSha256: string;
}

export interface Tier2BakeoffReceipt {
  readonly schemaVersion: typeof TIER2_BAKEOFF_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly seed: number;
  readonly caseCount: number;
  readonly unseenRepoCount: number;
  readonly armMetrics: Readonly<Record<Tier2BakeoffArm, Tier2BakeoffArmMetrics>>;
  readonly vsCodeMap: Tier2HoldoutReport;
  readonly vsBm25Baseline: Tier2HoldoutReport;
  readonly p95LatencyMs: number;
  readonly passesLatencyBudget: boolean;
  readonly decision: "promote_tier2" | "delete_unless_threshold_met";
  readonly cases: readonly Tier2BakeoffCaseReceipt[];
  readonly receiptSha256: string;
}

export interface RunTier2RetrieverBakeoffInput {
  readonly retrievalBridge: INativeRetrievalBridgeService;
  readonly codeMapService: Pick<ICodeMapService, "query">;
  readonly cases: readonly Tier2BakeoffCaseSpec[];
  readonly rankerSources?: Readonly<Record<string, string>>;
  readonly enforceBlindHoldoutMinimums?: boolean;
  readonly seed?: number;
  readonly now?: () => string;
}

const CODE_MAP_RESULT_HEADER_RE = /^\[(\d+)\]\s+(.+?),\s+lines?\s+\d+/gmu;

function sha256Hex(payload: string): string {
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function normalizeRelativePath(raw: string): string | null {
  const cleaned = raw.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "").replace(/^\/+/u, "").trim();
  if (!cleaned || /[\0\r\n]/u.test(cleaned)) return null;
  const segments = cleaned.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  return segments.join("/");
}

function nearestRankPercentile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return round6(sorted[index] ?? 0);
}

/**
 * Extracts ordered, deduplicated repository-relative file paths from `ICodeMapService.query({ action: "search" })`
 * rendered output (`[1] path/to/file.ts, lines 10–42 (Symbol)`).
 */
export function extractRankedPathsFromCodeMapText(text: string): string[] {
  const seen = new Set<string>();
  const ranked: string[] = [];
  for (const match of text.matchAll(CODE_MAP_RESULT_HEADER_RE)) {
    const rawPath = match[2];
    if (!rawPath) continue;
    const normalized = normalizeRelativePath(rawPath);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      ranked.push(normalized);
    }
  }
  return ranked;
}

function scoreSingleArm(
  cases: readonly { readonly relevantPaths: readonly string[]; readonly rankedPaths: readonly string[]; readonly elapsedMs: number }[],
  arm: Tier2BakeoffArm,
): Tier2BakeoffArmMetrics {
  let mrrSum = 0;
  let p5Sum = 0;
  let rawP5Sum = 0;
  const latencies: number[] = [];

  for (const item of cases) {
    const relevant = new Set(item.relevantPaths.map((p) => normalizeRelativePath(p) ?? p));
    const deduped = [...new Set(item.rankedPaths.map((p) => normalizeRelativePath(p) ?? p))];
    const firstHit = deduped.findIndex((p) => relevant.has(p));
    const hitsTop5 = deduped.slice(0, 5).filter((p) => relevant.has(p)).length;
    mrrSum += firstHit >= 0 ? 1 / (firstHit + 1) : 0;
    p5Sum += relevant.size > 0 ? hitsTop5 / Math.min(5, relevant.size) : 0;
    rawP5Sum += hitsTop5 / 5;
    latencies.push(item.elapsedMs);
  }

  const n = Math.max(1, cases.length);
  const p50LatencyMs = nearestRankPercentile(latencies, 0.5);
  const p95LatencyMs = nearestRankPercentile(latencies, 0.95);
  return {
    arm,
    mrr: round6(mrrSum / n),
    precisionAt5: round6(p5Sum / n),
    rawPrecisionAt5: round6(rawP5Sum / n),
    p50LatencyMs,
    p95LatencyMs,
    withinLatencyBudget: p95LatencyMs < TIER2_LOCATOR_P95_BUDGET_MS,
  };
}

function canonicalBakeoffDigestPayload(receipt: Omit<Tier2BakeoffReceipt, "receiptSha256">): string {
  return JSON.stringify({
    schemaVersion: receipt.schemaVersion,
    seed: receipt.seed,
    caseCount: receipt.caseCount,
    unseenRepoCount: receipt.unseenRepoCount,
    armMetrics: receipt.armMetrics,
    vsCodeMap: receipt.vsCodeMap,
    vsBm25Baseline: receipt.vsBm25Baseline,
    p95LatencyMs: receipt.p95LatencyMs,
    passesLatencyBudget: receipt.passesLatencyBudget,
    decision: receipt.decision,
    cases: receipt.cases,
  });
}

/**
 * Executes a paired pure-CPU bake-off comparing Tier-2 `orvlet-agent-locator` (`hybrid_graph` and
 * `bm25_symbol_baseline`) against `ICodeMapService` (`action: "search"`), producing a provenance-bound
 * JSON receipt verified under Council #10C thresholds (`>= +5.0 MRR pts`, `precision@5 >= 0.60`,
 * positive paired-bootstrap 95% CI lower bound, `p95 < 50 ms`, and zero anti-Goodhart lookup findings).
 */
export async function runTier2RetrieverBakeoff(
  input: RunTier2RetrieverBakeoffInput,
): Promise<Tier2BakeoffReceipt> {
  if (input.cases.length === 0) {
    throw new Error("Tier-2 retriever bake-off requires at least one case.");
  }

  const seed = input.seed ?? 3329;
  const generatedAt = (input.now ?? (() => new Date().toISOString()))();
  const caseReceipts: Tier2BakeoffCaseReceipt[] = [];
  const vsCodeMapCases: Tier2HoldoutCase[] = [];
  const vsBm25Cases: Tier2HoldoutCase[] = [];

  for (const spec of input.cases) {
    const limit = Math.max(5, Math.min(50, spec.limit ?? 10));
    const scope = {
      workspacePath: spec.workspacePath,
      ...(spec.workspaceIdentity !== undefined ? { workspaceIdentity: spec.workspaceIdentity } : {}),
      ...(spec.remoteSessionId !== undefined ? { remoteSessionId: spec.remoteSessionId } : {}),
    };

    const hybridRes = await input.retrievalBridge.locateTier2AgentTargets({
      ...scope,
      indexPath: spec.indexPath,
      ...(spec.schemaVersion !== undefined ? { schemaVersion: spec.schemaVersion } : {}),
      query: spec.query,
      limit,
      mode: "hybrid_graph",
      destinationSlot: "agent_context",
    });

    const bm25Res = await input.retrievalBridge.locateTier2AgentTargets({
      ...scope,
      indexPath: spec.indexPath,
      ...(spec.schemaVersion !== undefined ? { schemaVersion: spec.schemaVersion } : {}),
      query: spec.query,
      limit,
      mode: "bm25_symbol_baseline",
      destinationSlot: "agent_context",
    });

    const codeMapStart = performance.now();
    const codeMapRes = await input.codeMapService.query({
      workspace: scope,
      query: { action: "search", query: spec.query, limit },
    });
    const codeMapElapsedMs = round6(performance.now() - codeMapStart);

    const hybridRankedPaths = hybridRes.hits
      .map((hit) => normalizeRelativePath(hit.path))
      .filter((p): p is string => p !== null);
    const bm25RankedPaths = bm25Res.hits
      .map((hit) => normalizeRelativePath(hit.path))
      .filter((p): p is string => p !== null);
    const codeMapRankedPaths = extractRankedPathsFromCodeMapText(codeMapRes.text);
    const relevantPaths = spec.relevantPaths
      .map((p) => normalizeRelativePath(p))
      .filter((p): p is string => p !== null);

    const querySha256 = sha256Hex(spec.query);
    const rankingsSha256 = sha256Hex(
      JSON.stringify({
        caseId: spec.caseId,
        repoId: spec.repoId,
        querySha256,
        hybridRankedPaths,
        bm25RankedPaths,
        codeMapRankedPaths,
      }),
    );

    caseReceipts.push({
      caseId: spec.caseId,
      repoId: spec.repoId,
      querySha256,
      relevantPaths,
      hybridRankedPaths,
      bm25RankedPaths,
      codeMapRankedPaths,
      hybridElapsedMs: hybridRes.elapsedMs,
      bm25ElapsedMs: bm25Res.elapsedMs,
      codeMapElapsedMs,
      rankingsSha256,
    });

    vsCodeMapCases.push({
      caseId: spec.caseId,
      repoId: spec.repoId,
      relevantPaths,
      hybridRankedPaths,
      baselineRankedPaths: codeMapRankedPaths,
    });

    vsBm25Cases.push({
      caseId: spec.caseId,
      repoId: spec.repoId,
      relevantPaths,
      hybridRankedPaths,
      baselineRankedPaths: bm25RankedPaths,
    });
  }

  const [vsCodeMap, vsBm25Baseline] = await Promise.all([
    input.retrievalBridge.evaluateTier2Holdout({
      cases: vsCodeMapCases,
      ...(input.rankerSources ? { rankerSources: input.rankerSources } : {}),
      ...(input.enforceBlindHoldoutMinimums !== undefined
        ? { enforceBlindHoldoutMinimums: input.enforceBlindHoldoutMinimums }
        : {}),
      seed,
    }),
    input.retrievalBridge.evaluateTier2Holdout({
      cases: vsBm25Cases,
      ...(input.rankerSources ? { rankerSources: input.rankerSources } : {}),
      ...(input.enforceBlindHoldoutMinimums !== undefined
        ? { enforceBlindHoldoutMinimums: input.enforceBlindHoldoutMinimums }
        : {}),
      seed,
    }),
  ]);

  const hybridMetrics = scoreSingleArm(
    caseReceipts.map((c) => ({
      relevantPaths: c.relevantPaths,
      rankedPaths: c.hybridRankedPaths,
      elapsedMs: c.hybridElapsedMs,
    })),
    "hybrid_graph",
  );
  const bm25Metrics = scoreSingleArm(
    caseReceipts.map((c) => ({
      relevantPaths: c.relevantPaths,
      rankedPaths: c.bm25RankedPaths,
      elapsedMs: c.bm25ElapsedMs,
    })),
    "bm25_symbol_baseline",
  );
  const codeMapMetrics = scoreSingleArm(
    caseReceipts.map((c) => ({
      relevantPaths: c.relevantPaths,
      rankedPaths: c.codeMapRankedPaths,
      elapsedMs: c.codeMapElapsedMs,
    })),
    "code_map",
  );

  const p95LatencyMs = hybridMetrics.p95LatencyMs;
  const passesLatencyBudget = hybridMetrics.withinLatencyBudget;
  const promoted = vsCodeMap.promoted && vsBm25Baseline.promoted && passesLatencyBudget;

  const unsignedReceipt: Omit<Tier2BakeoffReceipt, "receiptSha256"> = {
    schemaVersion: TIER2_BAKEOFF_SCHEMA_VERSION,
    generatedAt,
    seed,
    caseCount: caseReceipts.length,
    unseenRepoCount: vsCodeMap.unseenRepoCount,
    armMetrics: {
      hybrid_graph: hybridMetrics,
      bm25_symbol_baseline: bm25Metrics,
      code_map: codeMapMetrics,
    },
    vsCodeMap,
    vsBm25Baseline,
    p95LatencyMs,
    passesLatencyBudget,
    decision: promoted ? "promote_tier2" : "delete_unless_threshold_met",
    cases: caseReceipts,
  };

  return {
    ...unsignedReceipt,
    receiptSha256: sha256Hex(canonicalBakeoffDigestPayload(unsignedReceipt)),
  };
}

/** Verifies that a Tier-2 bake-off receipt's SHA-256 digest matches its canonical rankings and metrics. */
export function verifyTier2BakeoffReceiptDigest(receipt: Tier2BakeoffReceipt): boolean {
  const { receiptSha256, ...rest } = receipt;
  return sha256Hex(canonicalBakeoffDigestPayload(rest)) === receiptSha256;
}
