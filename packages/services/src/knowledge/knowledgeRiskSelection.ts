// Risk-minimizing selection for parallel sub-query retrieval (specs/knowledge-subquery-retrieval.md,
// row 3018; method after Takehi, Diaz and Sakai, "Diversification as Risk Minimization", WSDM 2026).
// Pure functions: no I/O, no search calls.

/** Default tail fraction: the worst 10% of intents. */
export const KNOWLEDGE_RISK_BETA = 0.1;
const EPSILON = 1e-12;

export interface RiskIntent {
  /** Position in the sub-query list; keeps ties deterministic. */
  index: number;
  query: string;
  /** Relative intent probability, already positive. Normalized by the selector. */
  weight: number;
  /** Normalized rank relevance per passage key (1 for the top hit, 0 when not returned). */
  relevance: ReadonlyMap<string, number>;
  /** Oracle average relevance at the cut-off: the best this intent could get from its own list. */
  target: number;
  /** A failed sub-search has no result list and is excluded from the risk objective. */
  failed: boolean;
  /** Number of that sub-query's own hits in the final selection, for diagnostics. */
  listed: number;
}

export interface RiskCandidate<T> {
  key: string;
  value: T;
  /** Reciprocal-rank-fusion score, used after the risk and intent-weighted tie-breaks. */
  fused: number;
  /** Stable input order (the RRF order), the final tie-break. */
  order: number;
}

export interface RiskSelection<T> {
  selected: { key: string; value: T }[];
  /** Conditional value at risk of the selected set at `beta`. */
  vrisk: number;
  losses: number[];
  weights: number[];
  /** Intent-weighted average relevance of the selected set. */
  intentWeightedValue: number;
}

function normalizedWeights(intents: readonly RiskIntent[]): number[] {
  const active = intents.map((intent) => (!intent.failed && intent.weight > 0 ? intent.weight : 0));
  const total = active.reduce((sum, weight) => sum + weight, 0);
  if (total > 0) return active.map((weight) => weight / total);
  // Every active weight was zero: fall back to uniform over the intents that returned a list.
  const live = intents.filter((intent) => !intent.failed).length;
  return intents.map((intent) => (!intent.failed && live > 0 ? 1 / live : 0));
}

/**
 * VRisk (Rockafellar-Uryasev form): the expected loss of the worst `beta` fraction of intents.
 * `losses` and `weights` are per intent; weights sum to one over the active intents.
 */
export function computeVRisk(losses: readonly number[], weights: readonly number[], beta: number): number {
  const level = Math.min(1, Math.max(Number.EPSILON, beta));
  // The minimum of the convex piecewise-linear form is attained at one of the losses (or at 0).
  let best = Number.POSITIVE_INFINITY;
  for (const zeta of [0, ...losses]) {
    let value = zeta;
    for (let index = 0; index < losses.length; index += 1) {
      value += (weights[index] ?? 0) * Math.max(0, (losses[index] ?? 0) - zeta) / level;
    }
    if (value < best) best = value;
  }
  return best;
}

function intentWeightedValue(intents: readonly RiskIntent[], weights: readonly number[], selected: readonly string[], k: number): number {
  let total = 0;
  for (let index = 0; index < intents.length; index += 1) {
    const intent = intents[index]!;
    if (intent.failed) continue;
    let sum = 0;
    for (const key of selected) sum += intent.relevance.get(key) ?? 0;
    total += weights[index]! * (sum / k);
  }
  return total;
}

/** Per-intent loss of one selected set: the gap to that intent's own oracle average relevance. */
export function intentLosses(intents: readonly RiskIntent[], selected: readonly string[], k: number): number[] {
  return intents.map((intent) => {
    if (intent.failed) return 0;
    let sum = 0;
    for (const key of selected) sum += intent.relevance.get(key) ?? 0;
    return Math.max(0, intent.target - sum / k);
  });
}

/**
 * VRisker (Algorithm 1): at each rank, add the candidate that most reduces VRisk; ties go to the
 * candidate with the higher intent-weighted value, then to the existing RRF order. Every candidate
 * not returned by an intent has relevance zero for it, so a dominant sub-query cannot crowd the
 * top-k by itself once it is no longer the worst-served intent.
 */
export function selectRiskMinimizing<T>(
  candidates: readonly RiskCandidate<T>[],
  intents: readonly RiskIntent[],
  k: number,
  beta: number = KNOWLEDGE_RISK_BETA,
): RiskSelection<T> {
  const length = Math.max(0, Math.min(Math.trunc(k), candidates.length));
  const weights = normalizedWeights(intents);
  const active = intents.filter((intent) => !intent.failed);
  const selected: { key: string; value: T }[] = [];
  const keys: string[] = [];
  const remaining = [...candidates];

  if (length === 0 || active.length === 0) {
    return { selected, vrisk: 0, losses: [], weights, intentWeightedValue: 0 };
  }

  while (selected.length < length && remaining.length > 0) {
    let bestIndex = 0;
    let bestRisk = Number.POSITIVE_INFINITY;
    let bestValue = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < remaining.length; index += 1) {
      const candidate = remaining[index]!;
      const trial = [...keys, candidate.key];
      const risk = computeVRisk(intentLosses(intents, trial, length), weights, beta);
      const value = intentWeightedValue(intents, weights, trial, length);
      const safer = risk < bestRisk - EPSILON;
      const sameRisk = Math.abs(risk - bestRisk) <= EPSILON;
      const moreValue = value > bestValue + EPSILON;
      if (safer || (sameRisk && moreValue) || (sameRisk && Math.abs(value - bestValue) <= EPSILON && candidate.order < remaining[bestIndex]!.order)) {
        bestIndex = index;
        bestRisk = risk;
        bestValue = value;
      }
    }
    const [chosen] = remaining.splice(bestIndex, 1);
    selected.push({ key: chosen!.key, value: chosen!.value });
    keys.push(chosen!.key);
  }

  const losses = intentLosses(intents, keys, length);
  return {
    selected,
    vrisk: computeVRisk(losses, weights, beta),
    losses,
    weights,
    intentWeightedValue: intentWeightedValue(intents, weights, keys, length),
  };
}
