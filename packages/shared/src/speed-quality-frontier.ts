// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2926 (specs/speed-quality-frontier-row-2926.md): pure domain schema, Pareto-frontier math,
// honest gap detection, and runtime validation for the speed-quality frontier benchmark.
import { SPEED_QUALITY_FRONTIER_SNAPSHOT } from "./speed-quality-frontier-snapshot.js";

export const REQUIRED_COMPETITOR_ENGINES = [
  "mlx-lm",
  "llama.cpp",
  "lm-studio",
  "ollama",
  "splash",
  "kapitsa",
  "mtplx",
  "omlx",
] as const;

export type RequiredCompetitorEngine = (typeof REQUIRED_COMPETITOR_ENGINES)[number];

export type FrontierSourceKind =
  | "frontier-bench-2926"
  | "installed-comparators-1451"
  | "perf-matrix"
  | "family-compare"
  | "family-eval"
  | "qwen38-perf"
  | "task-tuning-2927";

export type FrontierStandingStatus = "on-frontier" | "trailing" | "partial" | "unmeasured";
export type FrontierGapBasis = "speed-and-quality" | "speed-only" | "orvlet-missing";

export interface FrontierPoint {
  readonly engine: string;
  readonly decodeTps: number;
  readonly prefillTps: number | null;
  /** Measured quality score in [0, 1], or null when only speed was measured. Never fabricated. */
  readonly quality: number | null;
  readonly qualityMetric?: string | null;
  readonly parityNote?: string | null;
  readonly sourceKind?: FrontierSourceKind;
  readonly receiptPath?: string;
}

export interface FrontierNotMeasured {
  readonly engine: string;
  readonly reason: string;
}

export interface FrontierGap {
  readonly against: string;
  readonly orvletVariant: string | null;
  readonly decodeTps: number;
  readonly quality: number | null;
  readonly basis: FrontierGapBasis;
  readonly summary: string;
}

export interface FrontierFamily {
  readonly family: string;
  readonly displayName: string;
  readonly checkpoint: string;
  readonly measuredAt: string;
  readonly machine: string;
  readonly points: readonly FrontierPoint[];
  readonly notMeasured: readonly FrontierNotMeasured[];
  readonly frontier: readonly string[];
  readonly status: FrontierStandingStatus;
  readonly onOrBeyond: boolean;
  readonly qualityMeasuredCount: number;
  readonly gap: FrontierGap | null;
  readonly plan: string | null;
  readonly rerunCommand: string;
}

export interface FrontierSnapshot {
  readonly row: 2926;
  readonly generatedAt: string;
  readonly machine: string;
  readonly suiteItems: number;
  readonly metric: string;
  readonly requiredCompetitors: readonly RequiredCompetitorEngine[];
  readonly families: readonly FrontierFamily[];
}

export interface FrontierSummary {
  readonly totalFamilies: number;
  readonly onFrontierCount: number;
  readonly trailingCount: number;
  readonly partialCount: number;
  readonly unmeasuredCount: number;
  readonly measuredPointsCount: number;
  readonly scoredQualityPointsCount: number;
}

export interface FrontierStandingResult {
  readonly status: FrontierStandingStatus;
  readonly frontier: readonly string[];
  readonly onOrBeyond: boolean;
  readonly qualityMeasuredCount: number;
  readonly gap: FrontierGap | null;
}

const ENGINE_LABELS: Readonly<Record<string, string>> = {
  orvlet: "Orvlet Engine",
  "orvlet-mlx": "Orvlet MLX",
  "orvlet-gguf": "Orvlet GGUF",
  "orvlet-mtp": "Orvlet MTP",
  "orvlet-dflash": "Orvlet DFlash2",
  "orvlet-compiled": "Orvlet Compiled",
  "orvlet-tuned": "Orvlet Tuned",
  "mlx-lm": "mlx-lm",
  "llama.cpp": "llama.cpp",
  "lm-studio": "LM Studio",
  ollama: "Ollama",
  splash: "Splash",
  kapitsa: "Kapitsa",
  mtplx: "MTPLX",
  omlx: "oMLX",
  "rapid-mlx": "rapid-mlx",
};

const ENGINE_ALIASES: Readonly<Record<string, string>> = {
  mlx_lm: "mlx-lm",
  "mlx-lm-mtp-cell": "mlx-lm",
  "llama-server": "llama.cpp",
  "llama.cpp": "llama.cpp",
  "lm studio": "lm-studio",
  lmstudio: "lm-studio",
  "lm-studio": "lm-studio",
  omlx: "omlx",
  mtplx: "mtplx",
  "mtplx-mtp": "mtplx",
  "mtplx-ar": "mtplx-ar",
  ollama: "ollama",
  splash: "splash",
  kapitsa: "kapitsa",
  "rapid-mlx": "rapid-mlx",
  "orvlet-mlx-mtp-cell": "orvlet-mtp",
};

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

export const speedQualityFrontier: FrontierSnapshot =
  SPEED_QUALITY_FRONTIER_SNAPSHOT as unknown as FrontierSnapshot;

export function isOrvletVariant(engine: string): boolean {
  return engine.toLowerCase().startsWith("orvlet");
}

export function normalizeEngineId(raw: string): string {
  const lowered = raw.trim().toLowerCase();
  return ENGINE_ALIASES[lowered] ?? lowered;
}

export function engineDisplayName(engine: string): string {
  return ENGINE_LABELS[normalizeEngineId(engine)] ?? engine;
}

export type ScoredFrontierPoint = FrontierPoint & { readonly quality: number };

export function isScoredFrontierPoint(point: FrontierPoint): point is ScoredFrontierPoint {
  return (
    Number.isFinite(point.decodeTps) &&
    point.decodeTps > 0 &&
    typeof point.quality === "number" &&
    Number.isFinite(point.quality) &&
    point.quality >= 0 &&
    point.quality <= 1
  );
}

/** True when `a` is >= `b` on both speed and quality and strictly better on at least one axis. */
export function frontierDominates(a: FrontierPoint, b: FrontierPoint): boolean {
  if (!isScoredFrontierPoint(a) || !isScoredFrontierPoint(b)) return false;
  return (
    a.decodeTps >= b.decodeTps &&
    a.quality >= b.quality &&
    (a.decodeTps > b.decodeTps || a.quality > b.quality)
  );
}

/** Non-dominated 2D Pareto frontier over scored points, sorted fastest-first. */
export function computeParetoFrontier(points: readonly FrontierPoint[]): readonly ScoredFrontierPoint[] {
  const scored = points.filter(isScoredFrontierPoint);
  return scored
    .filter((p) => !scored.some((q) => q !== p && frontierDominates(q, p)))
    .toSorted((left, right) => right.decodeTps - left.decodeTps || right.quality - left.quality);
}

function fastestPoint(points: readonly FrontierPoint[]): FrontierPoint | null {
  let best: FrontierPoint | null = null;
  for (const point of points) {
    if (!Number.isFinite(point.decodeTps) || point.decodeTps <= 0) continue;
    if (!best || point.decodeTps > best.decodeTps) best = point;
  }
  return best;
}

/**
 * Compute Orvlet's honest standing against competing engines for one model family.
 * `onOrBeyond` is true ONLY when both Orvlet and >= 1 competitor have measured speed + quality
 * on the same Mac and no competitor dominates Orvlet's best variant.
 */
export function evaluateFamilyStanding(
  orvletPoints: readonly FrontierPoint[],
  competitorPoints: readonly FrontierPoint[],
): FrontierStandingResult {
  const allPoints = [...orvletPoints, ...competitorPoints];
  const qualityMeasuredCount = allPoints.filter(isScoredFrontierPoint).length;
  if (allPoints.length === 0) {
    return { status: "unmeasured", frontier: [], onOrBeyond: false, qualityMeasuredCount: 0, gap: null };
  }

  const scoredOrvlet = orvletPoints.filter(isScoredFrontierPoint);
  const scoredCompetitors = competitorPoints.filter(isScoredFrontierPoint);
  if (scoredOrvlet.length > 0 && scoredCompetitors.length > 0) {
    const compEdge = computeParetoFrontier(scoredCompetitors);
    const orvletEdge = computeParetoFrontier(scoredOrvlet);
    const onOrBeyond = orvletEdge.some((o) => !scoredCompetitors.some((c) => frontierDominates(c, o)));
    if (onOrBeyond) {
      return { status: "on-frontier", frontier: compEdge.map((p) => p.engine), onOrBeyond: true, qualityMeasuredCount, gap: null };
    }
    const candidates = orvletEdge.flatMap((o) =>
      scoredCompetitors.filter((c) => frontierDominates(c, o)).map((c) => ({ o, c })),
    );
    candidates.sort(
      (x, y) =>
        x.c.decodeTps - x.o.decodeTps - (y.c.decodeTps - y.o.decodeTps) ||
        x.c.quality - x.o.quality - (y.c.quality - y.o.quality),
    );
    const nearest = candidates[0];
    const decodeDelta = nearest ? round1(nearest.c.decodeTps - nearest.o.decodeTps) : 0;
    const qualityDelta = nearest ? round3(nearest.c.quality - nearest.o.quality) : 0;
    return {
      status: "trailing",
      frontier: compEdge.map((p) => p.engine),
      onOrBeyond: false,
      qualityMeasuredCount,
      gap: nearest
        ? {
            against: nearest.c.engine,
            orvletVariant: nearest.o.engine,
            decodeTps: decodeDelta,
            quality: qualityDelta,
            basis: "speed-and-quality",
            summary: `${engineDisplayName(nearest.o.engine)} trails ${engineDisplayName(nearest.c.engine)} by ${decodeDelta} tok/s and ${Math.round(qualityDelta * 100)} percentage points.`,
          }
        : null,
    };
  }

  const bestCompetitor = fastestPoint(competitorPoints);
  const bestOrvlet = fastestPoint(orvletPoints);
  if (!bestOrvlet && bestCompetitor) {
    return {
      status: "trailing",
      frontier: [bestCompetitor.engine],
      onOrBeyond: false,
      qualityMeasuredCount,
      gap: {
        against: bestCompetitor.engine,
        orvletVariant: null,
        decodeTps: round1(bestCompetitor.decodeTps),
        quality: bestCompetitor.quality,
        basis: "orvlet-missing",
        summary: `Orvlet has no successful run on this family while ${engineDisplayName(bestCompetitor.engine)} reached ${round1(bestCompetitor.decodeTps)} tok/s.`,
      },
    };
  }

  if (bestOrvlet && bestCompetitor) {
    if (bestCompetitor.decodeTps > bestOrvlet.decodeTps) {
      const decodeDelta = round1(bestCompetitor.decodeTps - bestOrvlet.decodeTps);
      return {
        status: "trailing",
        frontier: [bestCompetitor.engine],
        onOrBeyond: false,
        qualityMeasuredCount,
        gap: {
          against: bestCompetitor.engine,
          orvletVariant: bestOrvlet.engine,
          decodeTps: decodeDelta,
          quality: null,
          basis: "speed-only",
          summary: `${engineDisplayName(bestOrvlet.engine)} trails ${engineDisplayName(bestCompetitor.engine)} by ${decodeDelta} tok/s (same-Mac speed receipt; quality suite unmeasured).`,
        },
      };
    }
    return { status: "partial", frontier: [bestCompetitor.engine], onOrBeyond: false, qualityMeasuredCount, gap: null };
  }

  return { status: "partial", frontier: [], onOrBeyond: false, qualityMeasuredCount, gap: null };
}

export function summarizeFrontierSnapshot(snapshot: FrontierSnapshot): FrontierSummary {
  let onFrontierCount = 0;
  let trailingCount = 0;
  let partialCount = 0;
  let unmeasuredCount = 0;
  let measuredPointsCount = 0;
  let scoredQualityPointsCount = 0;
  for (const family of snapshot.families) {
    if (family.status === "on-frontier") onFrontierCount += 1;
    else if (family.status === "trailing") trailingCount += 1;
    else if (family.status === "partial") partialCount += 1;
    else unmeasuredCount += 1;
    measuredPointsCount += family.points.length;
    scoredQualityPointsCount += family.points.filter(isScoredFrontierPoint).length;
  }
  return {
    totalFamilies: snapshot.families.length,
    onFrontierCount,
    trailingCount,
    partialCount,
    unmeasuredCount,
    measuredPointsCount,
    scoredQualityPointsCount,
  };
}

/** Validate a frontier snapshot at runtime; rejects fabricated scores or inconsistent standings. */
export function validateFrontierSnapshot(
  candidate: unknown,
): { readonly ok: true; readonly snapshot: FrontierSnapshot } | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!candidate || typeof candidate !== "object") return { ok: false, errors: ["snapshot must be an object"] };
  const snap = candidate as Partial<FrontierSnapshot>;
  if (snap.row !== 2926) errors.push("snapshot.row must equal 2926");
  if (typeof snap.metric !== "string" || !snap.metric.trim()) errors.push("snapshot.metric must be non-empty");
  if (!Array.isArray(snap.families)) return { ok: false, errors: [...errors, "snapshot.families must be an array"] };

  const seenFamilies = new Set<string>();
  for (const family of snap.families) {
    if (!family?.family) {
      errors.push("each family must have a non-empty family id");
      continue;
    }
    if (seenFamilies.has(family.family)) errors.push(`duplicate family id: ${family.family}`);
    seenFamilies.add(family.family);
    const familyPoints: readonly FrontierPoint[] = Array.isArray(family.points) ? family.points : [];
    const seenEngines = new Set<string>();
    for (const point of familyPoints) {
      if (seenEngines.has(point.engine)) errors.push(`${family.family}: duplicate engine point ${point.engine}`);
      seenEngines.add(point.engine);
      if (!Number.isFinite(point.decodeTps) || point.decodeTps <= 0) errors.push(`${family.family}/${point.engine}: invalid decodeTps`);
      if (point.prefillTps !== null && (!Number.isFinite(point.prefillTps) || point.prefillTps <= 0)) errors.push(`${family.family}/${point.engine}: invalid prefillTps`);
      if (point.quality !== null && (!Number.isFinite(point.quality) || point.quality < 0 || point.quality > 1)) errors.push(`${family.family}/${point.engine}: quality out of range`);
    }
    const expected = evaluateFamilyStanding(
      familyPoints.filter((p) => isOrvletVariant(p.engine)),
      familyPoints.filter((p) => !isOrvletVariant(p.engine)),
    );
    if (family.onOrBeyond !== expected.onOrBeyond) errors.push(`${family.family}: onOrBeyond mismatch`);
    if (family.status !== expected.status) errors.push(`${family.family}: status mismatch`);
    if (!family.onOrBeyond && (!family.plan || !family.plan.trim())) errors.push(`${family.family}: missing remediation plan`);
  }
  return errors.length === 0 ? { ok: true, snapshot: snap as FrontierSnapshot } : { ok: false, errors };
}
