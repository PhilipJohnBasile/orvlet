/* eslint-disable max-lines -- the pure LARA loop, its calibration and its summary share one module. */
/**
 * Calibrated active relevance assessment under a label budget (LARA, row 3019;
 * specs/lara-label-budget.md).
 *
 * A judge returns one probability vector over grades 0..k per item. Given a small human-label
 * budget, the method fits a calibration model from judge probabilities to human grades, selects the
 * item with the smallest calibrated margin (with a per-group coverage floor so one system cannot
 * consume the budget), records the human label and refits. When the budget is spent, the remaining
 * items get the calibrated argmax label.
 *
 * Pure: no file system, network, clock or randomness. The caller supplies the items, the budget and
 * the human-label callback. The module never invents a label: a callback that returns nothing leaves
 * the item unlabeled and reported as such.
 */

/** Default number of items selected by naive margin before calibrated selection starts. */
export const LARA_DEFAULT_WARMUP = 10;
/** Default L2 strength toward the identity calibration. */
export const LARA_DEFAULT_L2 = 0.05;
/** Gradient-descent steps for the final fit. */
export const LARA_FINAL_ITERATIONS = 400;
/** Gradient-descent steps per accepted label (warm start). */
export const LARA_INCREMENTAL_ITERATIONS = 30;

export interface LaraItem {
  readonly id: string;
  /** Group the item belongs to (a retrieval system); selection keeps groups covered when set. */
  readonly group?: string;
  /** Judge probability vector over grades 0..k. It need not sum to one; it is normalized. */
  readonly judgeProbabilities: readonly number[];
}

export interface LaraLabel {
  readonly itemId: string;
  readonly grade: number;
}

export interface CalibrationParameters {
  /** Multiplier on log-probabilities (inverse temperature). 1 keeps the judge's sharpness. */
  readonly temperature: number;
  /** Per-grade additive logit bias. */
  readonly bias: readonly number[];
}

export interface CalibrationFitOptions {
  readonly iterations?: number;
  readonly learningRate?: number;
  /** L2 pull toward the identity calibration (temperature 1, zero bias). */
  readonly l2?: number;
  /**
   * Weight each grade equally in the fit. Active selection deliberately over-samples uncertain
   * items, so an unweighted fit would learn that sample's grade prior instead of the judge's
   * miscalibration. On by default.
   */
  readonly balanced?: boolean;
}

export type LaraLabelCallback = (item: LaraItem) => number | null | undefined;

export interface LaraRunOptions extends CalibrationFitOptions {
  /** Items selected by naive margin before calibrated selection starts. */
  readonly warmup?: number;
  /** Keep every group at or below floor(budget / groups) labels before uncertainty wins. */
  readonly coverage?: boolean;
  /** Keep every predicted grade at or below floor(budget / grades) labels. */
  readonly gradeCoverage?: boolean;
}

export interface LaraRefusedLabel {
  readonly itemId: string;
  readonly reason: "callback-returned-nothing";
}

export interface LaraSelectionRecord {
  readonly itemId: string;
  readonly group?: string;
  readonly grade: number;
  /** Margin before the label: naive during warm-up, calibrated afterwards. */
  readonly margin: number;
  readonly calibrated: boolean;
}

export interface LaraRunResult {
  readonly selected: readonly LaraSelectionRecord[];
  readonly labels: readonly LaraLabel[];
  readonly refused: readonly LaraRefusedLabel[];
  readonly unlabeledIds: readonly string[];
  readonly parameters: CalibrationParameters;
  /** Calibrated argmax label for every item not labeled by a human. */
  readonly calibratedLabels: readonly LaraLabel[];
}

function fail(message: string): never {
  throw new Error(message);
}

/** Returns a normalized copy of a judge distribution; rejects non-finite or negative values. */
export function normalizeDistribution(probabilities: readonly number[]): number[] {
  if (probabilities.length < 2) fail("A judge distribution needs at least two grades.");
  let total = 0;
  for (const value of probabilities) {
    if (!Number.isFinite(value) || value < 0) fail("Judge probabilities must be finite and non-negative.");
    total += value;
  }
  if (!(total > 0)) fail("Judge probabilities must have a positive sum.");
  return probabilities.map((value) => value / total);
}

/** Softmax of `temperature * log(p) + bias`; the identity maps every distribution to itself. */
export function applyCalibration(probabilities: readonly number[], parameters: CalibrationParameters): number[] {
  const normalized = normalizeDistribution(probabilities);
  if (!Number.isFinite(parameters.temperature) || parameters.temperature <= 0) fail("Calibration temperature must be positive.");
  if (parameters.bias.length !== normalized.length) fail("Calibration bias has the wrong number of grades.");
  const logits = normalized.map(
    (probability, grade) => parameters.temperature * Math.log(Math.max(probability, 1e-6)) + parameters.bias[grade]!,
  );
  const maximum = Math.max(...logits);
  const exps = logits.map((logit) => Math.exp(logit - maximum));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map((value) => value / total);
}

/** Identity calibration: the judge distribution is used unchanged. */
export function identityCalibration(grades: number): CalibrationParameters {
  return { temperature: 1, bias: Array.from({ length: grades }, () => 0) };
}

interface Observation {
  readonly probabilities: readonly number[];
  readonly grade: number;
}

function softmax(logits: readonly number[]): number[] {
  const maximum = Math.max(...logits);
  const exps = logits.map((logit) => Math.exp(logit - maximum));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map((value) => value / total);
}

/**
 * Fits the calibration by full-batch gradient descent on the multinomial log-loss with an L2 pull
 * toward the identity. Starting from `initial` makes an incremental refit cheap and deterministic.
 */
export function fitCalibration(
  observations: readonly Observation[],
  options: CalibrationFitOptions = {},
  initial?: CalibrationParameters,
): CalibrationParameters {
  const iterations = options.iterations ?? LARA_FINAL_ITERATIONS;
  const learningRate = options.learningRate ?? 0.2;
  const l2 = options.l2 ?? LARA_DEFAULT_L2;
  if (iterations <= 0) fail("Calibration iterations must be positive.");
  if (!(learningRate > 0)) fail("Calibration learning rate must be positive.");
  if (l2 < 0) fail("Calibration L2 must not be negative.");
  if (observations.length === 0) return initial ?? identityCalibration(2);
  const grades = observations[0]!.probabilities.length;
  for (const observation of observations) {
    if (observation.probabilities.length !== grades) fail("Every observation needs the same number of grades.");
    if (!Number.isInteger(observation.grade) || observation.grade < 0 || observation.grade >= grades) {
      fail(`Grade ${observation.grade} is outside 0..${grades - 1}.`);
    }
  }
  const logs = observations.map((observation) => normalizeDistribution(observation.probabilities).map((value) => Math.log(Math.max(value, 1e-6))));
  let temperature = initial?.temperature ?? 1;
  let bias = [...(initial?.bias ?? Array.from({ length: grades }, () => 0))];
  if (bias.length !== grades) fail("Initial calibration bias has the wrong number of grades.");
  const targets = observations.map((observation) => {
    const oneHot = Array.from({ length: grades }, () => 0);
    oneHot[observation.grade] = 1;
    return oneHot;
  });
  // Class-balanced weights: 1/count(grade), rescaled to sum to the number of observations.
  const gradeCounts = Array.from({ length: grades }, () => 0);
  for (const observation of observations) gradeCounts[observation.grade] = gradeCounts[observation.grade]! + 1;
  const balanced = options.balanced ?? true;
  const weights = observations.map((observation) =>
    balanced ? 1 / gradeCounts[observation.grade]! : 1,
  );
  const weightTotal = weights.reduce((sum, value) => sum + value, 0);
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    let temperatureGradient = 0;
    const biasGradient = Array.from({ length: grades }, () => 0);
    for (let index = 0; index < observations.length; index += 1) {
      const features = logs[index]!;
      const predicted = softmax(features.map((feature, grade) => temperature * feature + bias[grade]!));
      const weight = (weights[index]! / weightTotal) * observations.length;
      for (let grade = 0; grade < grades; grade += 1) {
        const difference = (predicted[grade]! - targets[index]![grade]!) * weight;
        temperatureGradient += difference * features[grade]!;
        biasGradient[grade] = biasGradient[grade]! + difference;
      }
    }
    const scale = 1 / observations.length;
    temperature -= learningRate * (temperatureGradient * scale + l2 * (temperature - 1));
    temperature = Math.min(5, Math.max(0.05, temperature));
    for (let grade = 0; grade < grades; grade += 1) {
      bias[grade] = bias[grade]! - learningRate * (biasGradient[grade]! * scale + l2 * bias[grade]!);
    }
  }
  return { temperature, bias };
}

/** Top grade minus second grade; the naive-margin baseline uses the judge distribution unchanged. */
export function naiveMargin(probabilities: readonly number[]): number {
  const sorted = [...normalizeDistribution(probabilities)].sort((left, right) => right - left);
  return sorted[0]! - sorted[1]!;
}

/** Top calibrated grade minus second calibrated grade; smaller means more uncertain. */
export function calibratedMargin(probabilities: readonly number[], parameters: CalibrationParameters): number {
  return naiveMargin(applyCalibration(probabilities, parameters));
}

export function argmaxGrade(probabilities: readonly number[]): number {
  const normalized = normalizeDistribution(probabilities);
  let best = 0;
  for (let grade = 1; grade < normalized.length; grade += 1) {
    if (normalized[grade]! > normalized[best]!) best = grade;
  }
  return best;
}

/** Expected grade under a distribution; used when a ranking wants the soft estimate. */
export function expectedGrade(probabilities: readonly number[]): number {
  return normalizeDistribution(probabilities).reduce((sum, probability, grade) => sum + probability * grade, 0);
}

/**
 * Runs the budget loop. Selection before `warmup` labels uses the naive margin, then the calibrated
 * margin. When `coverage` is on and items carry groups, a group below floor(budget / groups) labels
 * is served first, so one system cannot take the whole budget. A refused label is recorded and the
 * item is never selected again.
 */
export function runLara(
  items: readonly LaraItem[],
  budget: number,
  label: LaraLabelCallback,
  options: LaraRunOptions = {},
): LaraRunResult {
  if (!Number.isInteger(budget) || budget < 0) fail("The label budget must be a non-negative integer.");
  if (items.length === 0 || budget === 0) {
    const grades = items[0]?.judgeProbabilities.length ?? 2;
    return {
      selected: [],
      labels: [],
      refused: [],
      unlabeledIds: items.map((item) => item.id),
      parameters: identityCalibration(grades),
      calibratedLabels: [],
    };
  }
  const grades = items[0]!.judgeProbabilities.length;
  for (const item of items) {
    if (item.judgeProbabilities.length !== grades) fail("Every item needs the same number of grades.");
  }
  const warmup = options.warmup ?? LARA_DEFAULT_WARMUP;
  const coverage = options.coverage ?? true;
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) fail(`Item id ${item.id} is not unique.`);
    seen.add(item.id);
  }
  const groups = [...new Set(items.flatMap((item) => (item.group === undefined ? [] : [item.group])))];
  const groupCounts = new Map<string, number>(groups.map((group) => [group, 0]));
  const gradeCoverage = options.gradeCoverage ?? true;
  const gradeCounts = Array.from({ length: grades }, () => 0);
  const selected: LaraSelectionRecord[] = [];
  const labels: LaraLabel[] = [];
  const refused: LaraRefusedLabel[] = [];
  const chosen = new Set<string>();
  const observations: Observation[] = [];
  let parameters = identityCalibration(grades);
  while (labels.length < budget) {
    const candidates = items.filter((item) => !chosen.has(item.id));
    if (candidates.length === 0) break;
    const calibrated = labels.length >= warmup;
    const marginOf = (item: LaraItem): number =>
      calibrated ? calibratedMargin(item.judgeProbabilities, parameters) : naiveMargin(item.judgeProbabilities);
    let next = candidates[0]!;
    let nextMargin = marginOf(next);
    let nextKey = Number.POSITIVE_INFINITY;
    for (let index = 0; index < candidates.length; index += 1) {
      const item = candidates[index]!;
      const margin = marginOf(item);
      // Coverage uses the raw argmax so a rare grade is still seen even while the calibration
      // still underweights it.
      const predicted = argmaxGrade(item.judgeProbabilities);
      // Group coverage first, then grade coverage, then uncertainty. Coverage is independent of the
      // calibration, so it applies from the first label; only the margin is naive during warm-up.
      // Lower is better: the group and grade seen least often come first, then the calibrated (or
      // naive) margin. The group term outweighs the grade term so one system cannot starve another.
      const groupSeen = coverage && item.group !== undefined ? (groupCounts.get(item.group) ?? 0) : 0;
      const gradeSeen = gradeCoverage ? gradeCounts[predicted]! : 0;
      const key = groupSeen * 1_000 + gradeSeen * 10 + margin + index / candidates.length / 1_000_000;
      if (key < nextKey) {
        next = item;
        nextMargin = margin;
        nextKey = key;
      }
    }
    chosen.add(next.id);
    const grade = label(next);
    if (grade === null || grade === undefined) {
      refused.push({ itemId: next.id, reason: "callback-returned-nothing" });
      continue;
    }
    if (!Number.isInteger(grade) || grade < 0 || grade >= grades) fail(`Label ${grade} for ${next.id} is outside 0..${grades - 1}.`);
    selected.push({ itemId: next.id, ...(next.group === undefined ? {} : { group: next.group }), grade, margin: nextMargin, calibrated });
    labels.push({ itemId: next.id, grade });
    if (next.group !== undefined) groupCounts.set(next.group, (groupCounts.get(next.group) ?? 0) + 1);
    gradeCounts[grade] = gradeCounts[grade]! + 1;
    observations.push({ probabilities: next.judgeProbabilities, grade });
    if (labels.length >= warmup) {
      parameters = fitCalibration(
        observations,
        { ...options, iterations: options.iterations ?? LARA_INCREMENTAL_ITERATIONS },
        parameters,
      );
    }
  }
  if (observations.length > 0) {
    parameters = fitCalibration(observations, options, parameters);
  }
  const labeledIds = new Set(labels.map((entry) => entry.itemId));
  const calibratedLabels = items
    .filter((item) => !labeledIds.has(item.id))
    .map((item) => ({ itemId: item.id, grade: argmaxGrade(applyCalibration(item.judgeProbabilities, parameters)) }));
  return {
    selected,
    labels,
    refused,
    unlabeledIds: items.filter((item) => !labeledIds.has(item.id)).map((item) => item.id),
    parameters,
    calibratedLabels,
  };
}

export interface LaraFixture {
  readonly name: string;
  readonly items: readonly LaraItem[];
  /** Full human labels, known only to the fixture and the label callback. */
  readonly gold: Readonly<Record<string, number>>;
}

export type LaraBaseline = "random" | "naive" | "naive-coverage";

export interface LaraMethodMetrics {
  readonly tauMean: number;
  readonly tauBySeed: readonly number[];
  /** Mean Kendall tau when unlabeled items keep the raw judge argmax (no calibration). */
  readonly rawTauMean: number;
  readonly maxRankDropMean: number;
  readonly eceBefore: number;
  readonly eceAfter: number;
  /** (before - after) / before; 0 when the judge is already perfectly calibrated. */
  readonly eceRelativeImprovement: number;
}

export interface LaraSeedDetail {
  readonly seed: number;
  readonly selectedIds: readonly string[];
  readonly labels: readonly LaraLabel[];
  readonly refused: readonly LaraRefusedLabel[];
  readonly parameters: CalibrationParameters;
  readonly tau: number;
  readonly rawTau: number;
  readonly maxRankDrop: number;
  readonly systems: readonly SystemRank[];
}

export interface LaraBudgetReport {
  readonly fraction: number;
  readonly labels: number;
  readonly methods: Readonly<Record<LaraBaseline | "lara", LaraMethodMetrics>>;
  /** Seeds where LARA's tau is strictly above the baseline's tau. */
  readonly laraAheadOfRandom: number;
  readonly laraAheadOfNaive: number;
  readonly laraDetail: LaraSeedDetail;
}

export interface LaraExperimentReport {
  readonly fixture: string;
  readonly seeds: number;
  readonly items: number;
  readonly budgets: readonly LaraBudgetReport[];
  readonly gate: {
    readonly tauAboveRandomAtEveryBudget: boolean;
    readonly tauAboveNaiveAtEveryBudget: boolean;
    readonly pairedPositiveAtLeast15Of20: boolean;
    readonly eceImprovesAtLeast10PercentAtEveryBudget: boolean;
  };
}

/** Deterministic 32-bit PRNG (mulberry32); only the random baseline and tie order use it. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(values: readonly T[], random: () => number): T[] {
  const order = [...values];
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    [order[index], order[swap]] = [order[swap]!, order[index]!];
  }
  return order;
}

function selectBaselineOrder(
  items: readonly LaraItem[],
  budget: number,
  baseline: LaraBaseline,
  seed: number,
): LaraItem[] {
  const random = seededRandom(seed);
  if (baseline === "random") return shuffled(items, random).slice(0, budget);
  const groups = [...new Set(items.flatMap((item) => (item.group === undefined ? [] : [item.group])))];
  const groupFloor = groups.length > 0 ? Math.max(1, Math.floor(budget / groups.length)) : 0;
  const counts = new Map<string, number>(groups.map((group) => [group, 0]));
  const remaining = [...items];
  const order: LaraItem[] = [];
  while (order.length < budget && remaining.length > 0) {
    let pool = remaining;
    if (baseline === "naive-coverage" && groups.length > 0) {
      const uncovered = remaining.filter((item) => item.group !== undefined && (counts.get(item.group) ?? 0) < groupFloor);
      if (uncovered.length > 0) pool = uncovered;
    }
    let next = pool[0]!;
    for (const item of pool.slice(1)) {
      if (naiveMargin(item.judgeProbabilities) < naiveMargin(next.judgeProbabilities)) next = item;
    }
    order.push(next);
    if (next.group !== undefined) counts.set(next.group, (counts.get(next.group) ?? 0) + 1);
    remaining.splice(remaining.indexOf(next), 1);
  }
  return order;
}

interface MethodOutcome {
  readonly selected: readonly LaraSelectionRecord[];
  readonly labels: readonly LaraLabel[];
  readonly parameters: CalibrationParameters;
  readonly tau: number;
  readonly rawTau: number;
  readonly maxRankDrop: number;
  readonly systems: readonly SystemRank[];
  readonly eceBefore: number;
  readonly eceAfter: number;
}

function measureMethod(
  fixture: LaraFixture,
  selected: readonly LaraSelectionRecord[],
  labels: readonly LaraLabel[],
  parameters: CalibrationParameters,
  mode: RankingMode,
): MethodOutcome {
  const ranking = rankSystems(fixture.items, labels, fixture.gold, parameters, mode);
  const rawRanking = rankSystems(fixture.items, labels, fixture.gold, parameters, "raw-argmax");
  const labeled = new Set(labels.map((entry) => entry.itemId));
  const heldOut = fixture.items.filter((item) => !labeled.has(item.id));
  const eceBefore = expectedCalibrationError(
    heldOut.map((item) => item.judgeProbabilities),
    heldOut.map((item) => fixture.gold[item.id] ?? fail(`No gold label for ${item.id}.`)),
  );
  const eceAfter = expectedCalibrationError(
    heldOut.map((item) => applyCalibration(item.judgeProbabilities, parameters)),
    heldOut.map((item) => fixture.gold[item.id] ?? fail(`No gold label for ${item.id}.`)),
  );
  return {
    selected,
    labels,
    parameters,
    tau: ranking.tau,
    rawTau: rawRanking.tau,
    maxRankDrop: ranking.maxRankDrop,
    systems: ranking.systems,
    eceBefore,
    eceAfter,
  };
}

function summarize(outcomes: readonly MethodOutcome[]): LaraMethodMetrics {
  const average = (values: readonly number[]) => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length);
  const eceBefore = average(outcomes.map((outcome) => outcome.eceBefore));
  const eceAfter = average(outcomes.map((outcome) => outcome.eceAfter));
  return {
    tauMean: average(outcomes.map((outcome) => outcome.tau)),
    tauBySeed: outcomes.map((outcome) => outcome.tau),
    rawTauMean: average(outcomes.map((outcome) => outcome.rawTau)),
    maxRankDropMean: average(outcomes.map((outcome) => outcome.maxRankDrop)),
    eceBefore,
    eceAfter,
    eceRelativeImprovement: eceBefore === 0 ? 0 : (eceBefore - eceAfter) / eceBefore,
  };
}

/**
 * Runs the acceptance protocol over one committed fixture: for each budget and seed, random,
 * naive-margin (with the same group coverage floor) and LARA select labels; the final calibrated
 * argmax ranking is compared with the full-label ranking by Kendall tau, and the held-out
 * calibration error is measured before and after calibration.
 */
export function evaluateLaraBudgets(
  fixture: LaraFixture,
  budgets: readonly number[],
  seeds = 20,
  labelOptions: LaraRunOptions = {},
): LaraExperimentReport {
  if (!Number.isInteger(seeds) || seeds < 1) fail("Seeds must be a positive integer.");
  const budgetsReport: LaraBudgetReport[] = [];
  for (const fraction of budgets) {
    if (!(fraction > 0 && fraction < 1)) fail("Each budget must be a fraction between 0 and 1.");
    const labels = Math.max(1, Math.round(fixture.items.length * fraction));
    const outcomes: Record<LaraBaseline | "lara", MethodOutcome[]> = { random: [], naive: [], "naive-coverage": [], lara: [] };
    let laraDetail: LaraSeedDetail | undefined;
    const runSelection = (baseline: LaraBaseline, calibrate: boolean, seed: number): MethodOutcome => {
      const order = selectBaselineOrder(fixture.items, labels, baseline, seed);
      const selected: LaraSelectionRecord[] = [];
      const humanLabels: LaraLabel[] = [];
      for (const item of order) {
        const grade = fixture.gold[item.id] ?? fail(`No gold label for ${item.id}.`);
        selected.push({
          itemId: item.id,
          ...(item.group === undefined ? {} : { group: item.group }),
          grade,
          margin: naiveMargin(item.judgeProbabilities),
          calibrated: false,
        });
        humanLabels.push({ itemId: item.id, grade });
      }
      if (!calibrate) {
        return measureMethod(fixture, selected, humanLabels, identityCalibration(fixture.items[0]!.judgeProbabilities.length), "raw-argmax");
      }
      const parameters = fitCalibration(
        humanLabels.map((entry) => ({
          probabilities: fixture.items.find((item) => item.id === entry.itemId)!.judgeProbabilities,
          grade: entry.grade,
        })),
        labelOptions,
      );
      return measureMethod(fixture, selected, humanLabels, parameters, "expected-grade");
    };
    for (let seed = 1; seed <= seeds; seed += 1) {
      // The paper's random and naive-margin baselines select labels but do not calibrate.
      outcomes.random.push(runSelection("random", false, seed));
      outcomes.naive.push(runSelection("naive", false, seed));
      // A stronger diagnostic baseline: the same naive selection with the calibration applied.
      outcomes["naive-coverage"].push(runSelection("naive-coverage", true, seed));
      const run = runLara(
        fixture.items,
        labels,
        (item) => fixture.gold[item.id] ?? null,
        labelOptions,
      );
      const measured = measureMethod(fixture, run.selected, run.labels, run.parameters, "expected-grade");
      outcomes.lara.push(measured);
      if (seed === 1) {
        laraDetail = {
          seed,
          selectedIds: run.selected.map((entry) => entry.itemId),
          labels: run.labels,
          refused: run.refused,
          parameters: run.parameters,
          tau: measured.tau,
          rawTau: measured.rawTau,
          maxRankDrop: measured.maxRankDrop,
          systems: measured.systems,
        };
      }
    }
    const laraTaus = outcomes.lara.map((outcome) => outcome.tau);
    budgetsReport.push({
      fraction,
      labels,
      methods: {
        random: summarize(outcomes.random),
        naive: summarize(outcomes.naive),
        "naive-coverage": summarize(outcomes["naive-coverage"]),
        lara: summarize(outcomes.lara),
      },
      laraAheadOfRandom: laraTaus.filter((tau, index) => tau > outcomes.random[index]!.tau).length,
      laraAheadOfNaive: laraTaus.filter((tau, index) => tau > outcomes["naive-coverage"][index]!.tau).length,
      laraDetail: laraDetail!,
    });
  }
  const threshold = Math.min(15, seeds);
  return {
    fixture: fixture.name,
    seeds,
    items: fixture.items.length,
    budgets: budgetsReport,
    gate: {
      tauAboveRandomAtEveryBudget: budgetsReport.every((entry) => entry.methods.lara.tauMean > entry.methods.random.tauMean),
      tauAboveNaiveAtEveryBudget: budgetsReport.every((entry) => entry.methods.lara.tauMean > entry.methods.naive.tauMean),
      pairedPositiveAtLeast15Of20: budgetsReport.every(
        (entry) => entry.laraAheadOfRandom >= threshold && entry.laraAheadOfNaive >= threshold,
      ),
      eceImprovesAtLeast10PercentAtEveryBudget: budgetsReport.every((entry) => entry.methods.lara.eceRelativeImprovement >= 0.1),
    },
  };
}

/**
 * Expected calibration error of a full probability matrix on the given labels, with 10 equal-width
 * confidence bins. Empty bins are skipped; an empty input has ECE 0.
 */
export function expectedCalibrationError(
  predictions: readonly (readonly number[])[],
  labels: readonly number[],
  bins = 10,
): number {
  if (predictions.length !== labels.length) fail("Predictions and labels must have the same length.");
  if (predictions.length === 0) return 0;
  if (!Number.isInteger(bins) || bins < 1) fail("ECE bins must be a positive integer.");
  const totals = Array.from({ length: bins }, () => ({ count: 0, confidence: 0, correct: 0 }));
  for (let index = 0; index < predictions.length; index += 1) {
    const normalized = normalizeDistribution(predictions[index]!);
    const confidence = Math.max(...normalized);
    const predicted = argmaxGrade(normalized);
    const bin = Math.min(bins - 1, Math.max(0, Math.floor(confidence * bins)));
    totals[bin]!.count += 1;
    totals[bin]!.confidence += confidence;
    totals[bin]!.correct += predicted === labels[index] ? 1 : 0;
  }
  let error = 0;
  for (const bin of totals) {
    if (bin.count === 0) continue;
    const confidence = bin.confidence / bin.count;
    const accuracy = bin.correct / bin.count;
    error += (bin.count / predictions.length) * Math.abs(accuracy - confidence);
  }
  return error;
}

/** Kendall tau-b between two rankings of the same distinct entities. */
export function kendallTau(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length) fail("Kendall tau needs two rankings of the same length.");
  let concordant = 0;
  let discordant = 0;
  let tiedLeft = 0;
  let tiedRight = 0;
  for (let first = 0; first < left.length; first += 1) {
    for (let second = first + 1; second < left.length; second += 1) {
      const leftSign = Math.sign(left[first]! - left[second]!);
      const rightSign = Math.sign(right[first]! - right[second]!);
      if (leftSign === 0 && rightSign === 0) continue;
      if (leftSign === 0) tiedLeft += 1;
      else if (rightSign === 0) tiedRight += 1;
      else if (leftSign === rightSign) concordant += 1;
      else discordant += 1;
    }
  }
  const denominator = Math.sqrt((concordant + discordant + tiedLeft) * (concordant + discordant + tiedRight));
  return denominator === 0 ? 0 : (concordant - discordant) / denominator;
}

export type RankingMode = "calibrated-argmax" | "expected-grade" | "raw-argmax";

export interface SystemRank {
  readonly group: string;
  readonly score: number;
  readonly fullScore: number;
  readonly rank: number;
  readonly fullRank: number;
}

export interface SystemRanking {
  readonly systems: readonly SystemRank[];
  readonly tau: number;
  readonly maxRankDrop: number;
}

/**
 * Ranks groups (systems) by their mean grade. Human-labeled items use the human grade; the rest use
 * the calibrated label (`calibrated-argmax`), the calibrated expectation, or the raw judge argmax.
 */
export function rankSystems(
  items: readonly LaraItem[],
  labels: readonly LaraLabel[],
  gold: Readonly<Record<string, number>>,
  parameters: CalibrationParameters,
  mode: RankingMode = "calibrated-argmax",
): SystemRanking {
  const groups = [...new Set(items.flatMap((item) => (item.group === undefined ? [] : [item.group])))];
  if (groups.length === 0) fail("Ranking systems needs items with groups.");
  const labeled = new Map(labels.map((entry) => [entry.itemId, entry.grade]));
  const estimated = (item: LaraItem): number => {
    if (labeled.has(item.id)) return labeled.get(item.id)!;
    if (mode === "raw-argmax") return argmaxGrade(item.judgeProbabilities);
    const calibrated = applyCalibration(item.judgeProbabilities, parameters);
    return mode === "expected-grade" ? expectedGrade(calibrated) : argmaxGrade(calibrated);
  };
  const estimatedScores = groups.map((group) => {
    const members = items.filter((item) => item.group === group);
    return { group, score: members.reduce((sum, item) => sum + estimated(item), 0) / members.length };
  });
  const fullScores = groups.map((group) => {
    const members = items.filter((item) => item.group === group);
    return { group, score: members.reduce((sum, item) => sum + (gold[item.id] ?? fail(`No gold label for ${item.id}.`)), 0) / members.length };
  });
  const rank = (scores: readonly { group: string; score: number }[]): Map<string, number> =>
    new Map(
      [...scores]
        .sort((left, right) => right.score - left.score || left.group.localeCompare(right.group))
        .map((entry, index) => [entry.group, index + 1]),
    );
  const estimatedRanks = rank(estimatedScores);
  const fullRanks = rank(fullScores);
  const systems = groups.map((group) => ({
    group,
    score: estimatedScores.find((entry) => entry.group === group)!.score,
    fullScore: fullScores.find((entry) => entry.group === group)!.score,
    rank: estimatedRanks.get(group)!,
    fullRank: fullRanks.get(group)!,
  }));
  const tau = kendallTau(
    systems.map((entry) => entry.score),
    systems.map((entry) => entry.fullScore),
  );
  const maxRankDrop = Math.max(...systems.map((entry) => Math.abs(entry.rank - entry.fullRank)));
  return { systems, tau, maxRankDrop };
}
