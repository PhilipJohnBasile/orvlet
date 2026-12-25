// Rows 2796 and 2797 (specs/verifier-audit-row2796-2797.md). Pure: no I/O. A verifier is a function taking a sample and
// returning pass (true) or fail (false); the gold-set audit measures it before it may filter data or score a reward.
import { z } from "zod";

export type Verifier<S> = (sample: S) => boolean | Promise<boolean>;
export interface GoldSample<S> { id: string; sample: S; label: "good" | "bad" }
export interface AuditPolicy { maxFalsePositiveRate: number; minBad?: number; minGood?: number; maxErrorRate?: number }

const rate = z.number().min(0).max(1).nullable();
export const VerifierAuditReportSchema = z.object({
  name: z.string(),
  good: z.number().int().nonnegative(),
  bad: z.number().int().nonnegative(),
  falsePositives: z.number().int().nonnegative(),
  falseNegatives: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  falsePositiveRate: rate,
  falseNegativeRate: rate,
  falsePositiveUpper95: rate,
  maxFalsePositiveRate: z.number().min(0).max(1),
  usable: z.boolean(),
  reasons: z.array(z.string()),
});
export type VerifierAuditReport = z.infer<typeof VerifierAuditReportSchema>;

const checkMetrics = z.object({ name: z.string(), falsePositiveRate: rate, falseNegativeRate: rate });
export const CompositeVerifierReportSchema = z.object({
  checkNames: z.array(z.string()),
  weights: z.array(z.number()),
  bias: z.number(),
  threshold: z.number(),
  trainSize: z.number().int().nonnegative(),
  heldOutSize: z.number().int().nonnegative(),
  maxFalseNegativeRate: z.number().min(0).max(1),
  trainComposite: checkMetrics,
  heldOutComposite: checkMetrics,
  heldOutSingles: z.array(checkMetrics),
  bestSingle: checkMetrics.nullable(),
  compositeBeatsBestSingle: z.boolean(),
  audit: VerifierAuditReportSchema,
  notes: z.array(z.string()),
});
export type CompositeVerifierReport = z.infer<typeof CompositeVerifierReportSchema>;

export const parseVerifierAuditReport = (value: unknown): VerifierAuditReport => VerifierAuditReportSchema.parse(value);
export const parseCompositeVerifierReport = (value: unknown): CompositeVerifierReport => CompositeVerifierReportSchema.parse(value);

export class VerifierRefusedError extends Error {
  constructor(readonly report: VerifierAuditReport) {
    super(`Verifier "${report.name}" refused: ${report.reasons.join("; ")}`);
    this.name = "VerifierRefusedError";
  }
}

const ratio = (num: number, den: number): number | null => (den === 0 ? null : num / den);

/** Wilson score upper bound (95%) for num successes in den trials. */
function wilsonUpper(num: number, den: number): number | null {
  if (den === 0) return null;
  const z2 = 1.96 * 1.96, p = num / den;
  const centre = p + z2 / (2 * den);
  const margin = 1.96 * Math.sqrt((p * (1 - p)) / den + z2 / (4 * den * den));
  return Math.min(1, (centre + margin) / (1 + z2 / den));
}

async function runSafely<S>(verifier: Verifier<S>, sample: S): Promise<boolean | "error"> {
  try { return (await verifier(sample)) === true; } catch { return "error"; }
}

export async function auditVerifier<S>(verifier: Verifier<S>, goldSet: readonly GoldSample<S>[], policy: AuditPolicy, name = "verifier"): Promise<VerifierAuditReport> {
  if (!(policy.maxFalsePositiveRate >= 0 && policy.maxFalsePositiveRate <= 1)) throw new RangeError("maxFalsePositiveRate must be between 0 and 1");
  const minBad = policy.minBad ?? 5, minGood = policy.minGood ?? 5, maxErrorRate = policy.maxErrorRate ?? 0.05;
  let good = 0, bad = 0, fp = 0, fn = 0, errors = 0;
  for (const item of goldSet) {
    const out = await runSafely(verifier, item.sample);
    if (out === "error") errors++;
    const passed = out === true;
    if (item.label === "good") { good++; if (!passed) fn++; } else { bad++; if (passed) fp++; }
  }
  const fpr = ratio(fp, bad);
  const reasons: string[] = [];
  if (bad < minBad) reasons.push(`gold set has ${bad} bad samples; at least ${minBad} are needed to estimate the false-positive rate`);
  if (good < minGood) reasons.push(`gold set has ${good} good samples; at least ${minGood} are needed to estimate the false-negative rate`);
  if (fpr !== null && fpr > policy.maxFalsePositiveRate) reasons.push(`false-positive rate ${fpr.toFixed(3)} exceeds the limit ${policy.maxFalsePositiveRate}`);
  const errorRate = ratio(errors, goldSet.length);
  if (errorRate !== null && errorRate > maxErrorRate) reasons.push(`verifier errored on ${errors} of ${goldSet.length} samples (limit ${maxErrorRate})`);
  return {
    name, good, bad, falsePositives: fp, falseNegatives: fn, errors,
    falsePositiveRate: fpr, falseNegativeRate: ratio(fn, good), falsePositiveUpper95: wilsonUpper(fp, bad),
    maxFalsePositiveRate: policy.maxFalsePositiveRate, usable: reasons.length === 0, reasons,
  };
}

/** Data filters and RL rewards obtain their verifier through this; an unusable audit throws. */
export function requireAuditedVerifier<S>(verifier: Verifier<S>, report: VerifierAuditReport): Verifier<S> {
  if (!report.usable) throw new VerifierRefusedError(report);
  return verifier;
}

export interface NamedCheck<S> { name: string; check: Verifier<S> }
export interface CompositeOptions {
  maxFalsePositiveRate: number;
  maxFalseNegativeRate?: number;
  trainFraction?: number;
  seed?: number;
  iterations?: number;
  learningRate?: number;
  l2?: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Full-batch logistic regression with L2, zero start and fixed iterations: deterministic. y=1 means good. */
export function fitLogistic(features: readonly (readonly number[])[], labels: readonly number[], iterations = 600, learningRate = 0.5, l2 = 0.001): { weights: number[]; bias: number } {
  const dim = features[0]?.length ?? 0, n = features.length;
  const w = Array.from({ length: dim }, () => 0);
  let b = 0;
  for (let it = 0; it < iterations && n > 0; it++) {
    const gw = Array.from({ length: dim }, () => 0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      const x = features[i]!;
      let z = b;
      for (let j = 0; j < dim; j++) z += w[j]! * x[j]!;
      const err = sigmoid(z) - labels[i]!;
      for (let j = 0; j < dim; j++) gw[j]! += err * x[j]!;
      gb += err;
    }
    for (let j = 0; j < dim; j++) w[j]! -= learningRate * (gw[j]! / n + l2 * w[j]!);
    b -= learningRate * (gb / n);
  }
  return { weights: w, bias: b };
}

interface Rates { fpr: number | null; fnr: number | null }
function rates(passed: readonly boolean[], labels: readonly ("good" | "bad")[]): Rates {
  let good = 0, bad = 0, fp = 0, fn = 0;
  labels.forEach((label, i) => { if (label === "good") { good++; if (!passed[i]) fn++; } else { bad++; if (passed[i]) fp++; } });
  return { fpr: ratio(fp, bad), fnr: ratio(fn, good) };
}

export interface CompositeFit<S> { verifier: Verifier<S>; report: CompositeVerifierReport }

export async function fitCompositeVerifier<S>(checks: readonly NamedCheck<S>[], goldSet: readonly GoldSample<S>[], options: CompositeOptions): Promise<CompositeFit<S>> {
  if (checks.length === 0) throw new RangeError("at least one check is required");
  const maxFnr = options.maxFalseNegativeRate ?? 0.25, frac = options.trainFraction ?? 0.5;
  if (!(frac > 0 && frac < 1)) throw new RangeError("trainFraction must be between 0 and 1 (exclusive)");
  const rng = mulberry32(options.seed ?? 1);
  const shuffled = (label: "good" | "bad") => {
    const items = goldSet.filter((g) => g.label === label).slice();
    for (let i = items.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [items[i], items[j]] = [items[j]!, items[i]!]; }
    return items;
  };
  const train: GoldSample<S>[] = [], held: GoldSample<S>[] = [];
  for (const group of [shuffled("good"), shuffled("bad")]) {
    const cut = Math.round(group.length * frac);
    train.push(...group.slice(0, cut)); held.push(...group.slice(cut));
  }
  const featurize = async (items: readonly GoldSample<S>[]) => Promise.all(items.map(async (g) => Promise.all(checks.map(async (c) => ((await runSafely(c.check, g.sample)) === true ? 1 : 0)))));
  const trainX = await featurize(train), heldX = await featurize(held);
  const trainLabels = train.map((g) => g.label), heldLabels = held.map((g) => g.label);
  const { weights, bias } = fitLogistic(trainX, trainLabels.map((l) => (l === "good" ? 1 : 0)), options.iterations, options.learningRate, options.l2);
  const score = (x: readonly number[]) => sigmoid(bias + x.reduce((s, v, j) => s + v * weights[j]!, 0));

  // Threshold from train only: lowest FPR with FNR within the limit; accept when score >= threshold.
  const trainScores = trainX.map(score);
  const candidates = [...new Set(trainScores)].sort((a, b) => a - b);
  let threshold = candidates.length ? candidates[candidates.length - 1]! + 1e-9 : 1;
  let best: { fpr: number; fnr: number } | null = null;
  for (const t of candidates) {
    const r = rates(trainScores.map((s) => s >= t), trainLabels);
    if (r.fpr === null || r.fnr === null || r.fnr > maxFnr) continue;
    if (best === null || r.fpr < best.fpr || (r.fpr === best.fpr && r.fnr < best.fnr)) { best = { fpr: r.fpr, fnr: r.fnr }; threshold = t; }
  }
  const compositePass = (x: readonly number[]) => score(x) >= threshold;
  const verifier: Verifier<S> = async (sample) => compositePass(await Promise.all(checks.map(async (c) => ((await runSafely(c.check, sample)) === true ? 1 : 0))));

  const trainR = rates(trainX.map(compositePass), trainLabels), heldR = rates(heldX.map(compositePass), heldLabels);
  const singles = checks.map((c, j) => { const r = rates(heldX.map((x) => x[j] === 1), heldLabels); return { name: c.name, falsePositiveRate: r.fpr, falseNegativeRate: r.fnr }; });
  const eligible = singles.filter((s) => s.falsePositiveRate !== null && s.falseNegativeRate !== null && s.falseNegativeRate <= maxFnr);
  const youden = (s: (typeof singles)[number]) => (s.falsePositiveRate === null || s.falseNegativeRate === null ? -Infinity : 1 - s.falseNegativeRate - s.falsePositiveRate);
  const pool = eligible.length ? eligible : singles;
  const bestSingle = pool.reduce<(typeof singles)[number] | null>((acc, s) => {
    if (acc === null) return s;
    if (eligible.length) return (s.falsePositiveRate ?? 2) < (acc.falsePositiveRate ?? 2) ? s : acc;
    return youden(s) > youden(acc) ? s : acc;
  }, null);

  const withinFnr = heldR.fnr !== null && heldR.fnr <= maxFnr;
  const beats = withinFnr && heldR.fpr !== null && bestSingle?.falsePositiveRate != null && heldR.fpr < bestSingle.falsePositiveRate;
  const audit = await auditVerifier(verifier, held, { maxFalsePositiveRate: options.maxFalsePositiveRate }, "composite");
  const notes: string[] = [];
  if (!eligible.length) notes.push("no single check met the false-negative limit on held-out data; the best single was chosen by Youden J");
  if (!withinFnr) notes.push("composite exceeds the false-negative limit on held-out data");
  if (!beats) notes.push("composite did not achieve a lower held-out false-positive rate than the best single check");
  return {
    verifier,
    report: {
      checkNames: checks.map((c) => c.name), weights, bias, threshold, trainSize: train.length, heldOutSize: held.length, maxFalseNegativeRate: maxFnr,
      trainComposite: { name: "composite", falsePositiveRate: trainR.fpr, falseNegativeRate: trainR.fnr },
      heldOutComposite: { name: "composite", falsePositiveRate: heldR.fpr, falseNegativeRate: heldR.fnr },
      heldOutSingles: singles, bestSingle, compositeBeatsBestSingle: beats, audit, notes,
    },
  };
}
