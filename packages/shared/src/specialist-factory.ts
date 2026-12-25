/**
 * Verified specialist factory (specs/specialist-factory.md, rows 2761 and 2718-2726).
 *
 * From a folder of the user's material Orvlet grows a local specialist: a canon prompt, verifier gates
 * that must pass a gold good/bad audit, a verified best-of-N loop with a local teacher that also yields
 * a distillation dataset, a three-arm blind panel before shipping, and a verified / unverifiable /
 * failed label on every answer. Ideas from earlier projects by the same author (sole
 * author, MIT). Pure: the caller supplies the model call and the clock-free randomness (a seed).
 */
export interface GateRule {
  readonly id: string;
  readonly description: string;
  /** Regex source the answer must match (`must`) or must not match (`mustNot`). */
  readonly must?: string;
  readonly mustNot?: string;
  readonly maxChars?: number;
  readonly minChars?: number;
  /** Extra RegExp flags for `must` / `mustNot`, for example `i`. */
  readonly flags?: string;
}

export interface Verdict {
  readonly passed: boolean;
  readonly failed: readonly string[];
}

export function runGate(rules: readonly GateRule[], answer: string): Verdict {
  const failed: string[] = [];
  for (const rule of rules) {
    const flags = `u${rule.flags ?? ""}`;
    if (rule.must !== undefined && !new RegExp(rule.must, flags).test(answer)) failed.push(rule.id);
    else if (rule.mustNot !== undefined && new RegExp(rule.mustNot, flags).test(answer)) failed.push(rule.id);
    else if (rule.maxChars !== undefined && answer.length > rule.maxChars) failed.push(rule.id);
    else if (rule.minChars !== undefined && answer.length < rule.minChars) failed.push(rule.id);
  }
  return { passed: failed.length === 0, failed };
}

export interface GoldSet {
  readonly good: readonly string[];
  readonly bad: readonly string[];
}

export interface GateAudit {
  readonly falsePositiveRate: number;
  readonly falseNegativeRate: number;
  readonly acceptedBad: readonly string[];
  readonly rejectedGood: readonly string[];
  readonly usable: boolean;
  readonly reason: string;
}

/** Row 2718: a gate may be used only when it accepts (almost) no known-bad answer. */
export function auditGate(rules: readonly GateRule[], gold: GoldSet, limits = { maxFalsePositive: 0, maxFalseNegative: 0.2, minEach: 3 }): GateAudit {
  if (gold.good.length < limits.minEach || gold.bad.length < limits.minEach) {
    return { falsePositiveRate: NaN, falseNegativeRate: NaN, acceptedBad: [], rejectedGood: [], usable: false, reason: `The gold set needs at least ${limits.minEach} good and ${limits.minEach} bad answers.` };
  }
  const acceptedBad = gold.bad.filter((answer) => runGate(rules, answer).passed);
  const rejectedGood = gold.good.filter((answer) => !runGate(rules, answer).passed);
  const fp = acceptedBad.length / gold.bad.length;
  const fn = rejectedGood.length / gold.good.length;
  const usable = fp <= limits.maxFalsePositive && fn <= limits.maxFalseNegative;
  return {
    falsePositiveRate: fp,
    falseNegativeRate: fn,
    acceptedBad,
    rejectedGood,
    usable,
    reason: usable ? "Gate accepts no known-bad answer within the limits." : fp > limits.maxFalsePositive ? `Gate accepts ${acceptedBad.length} of ${gold.bad.length} known-bad answers.` : `Gate rejects ${rejectedGood.length} of ${gold.good.length} known-good answers.`,
  };
}

/** Row 2720: several gates combined by weights fitted on the gold set (accuracy-proportional). */
export function fitCompositeGate(gates: ReadonlyArray<{ id: string; rules: readonly GateRule[] }>, gold: GoldSet): { weights: Record<string, number>; judge: (answer: string) => number } {
  const total = gold.good.length + gold.bad.length;
  const weights: Record<string, number> = {};
  for (const gate of gates) {
    const right = gold.good.filter((answer) => runGate(gate.rules, answer).passed).length + gold.bad.filter((answer) => !runGate(gate.rules, answer).passed).length;
    const accuracy = right / total;
    weights[gate.id] = Math.max(0, accuracy - 0.5) * 2;
  }
  const sum = Object.values(weights).reduce((a, b) => a + b, 0);
  return {
    weights,
    judge: (answer) => (sum === 0 ? 0 : gates.reduce((score, gate) => score + (weights[gate.id] ?? 0) * (runGate(gate.rules, answer).passed ? 1 : 0), 0) / sum),
  };
}

export type AnswerLabel = "verified" | "unverifiable" | "failed";

/** Row 2723: every answer carries a label; an unaudited gate can never produce "verified". */
export function labelAnswer(args: { gateUsable: boolean; gateRules: readonly GateRule[]; answer: string }): { label: AnswerLabel; failed: readonly string[] } {
  if (!args.gateUsable) return { label: "unverifiable", failed: [] };
  const verdict = runGate(args.gateRules, args.answer);
  return { label: verdict.passed ? "verified" : "failed", failed: verdict.failed };
}

export type ModelCall = (messages: ReadonlyArray<{ role: "system" | "user"; content: string }>, options: { temperature: number }) => Promise<string>;

export interface VerifiedAnswer {
  readonly answer: string;
  readonly label: AnswerLabel;
  readonly attempts: number;
  readonly failed: readonly string[];
}

/** Best-of-N with the gate and one repair hint; returns the first passing answer or the last attempt. */
export async function answerWithVerifier(args: { call: ModelCall; system: string; question: string; rules: readonly GateRule[]; gateUsable: boolean; attempts: number }): Promise<VerifiedAnswer> {
  let last = "";
  let failed: readonly string[] = [];
  for (let attempt = 1; attempt <= args.attempts; attempt += 1) {
    const hint = attempt > 1 && failed.length > 0 ? `\n\nYour previous answer broke these rules: ${failed.join(", ")}. Fix them and answer again.` : "";
    last = (await args.call([{ role: "system", content: args.system }, { role: "user", content: args.question + hint }], { temperature: attempt === 1 ? 0 : 0.7 })).trim();
    const labelled = labelAnswer({ gateUsable: args.gateUsable, gateRules: args.rules, answer: last });
    failed = labelled.failed;
    if (labelled.label === "verified" || labelled.label === "unverifiable") return { answer: last, label: labelled.label, attempts: attempt, failed };
  }
  return { answer: last, label: "failed", attempts: args.attempts, failed };
}

export interface DistillExample {
  readonly question: string;
  readonly answer: string;
  readonly attempts: number;
}

export type Arm = "base" | "canon" | "specialist";

export interface PanelCase {
  readonly question: string;
  readonly answers: Record<Arm, string>;
}

export interface PanelResult {
  /** Blind order per case: which arm was shown as A, B and C. */
  readonly order: ReadonlyArray<readonly Arm[]>;
  readonly passRate: Record<Arm, number>;
  readonly wins: Record<Arm, number>;
  readonly ships: boolean;
  readonly reason: string;
}

/** A small local hash keeps this module usable in the renderer (no Node built-ins). */
function seedKey(value: string): number {
  let hash = 0x811c9dc5;
  for (const char of value) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function seededOrder(seed: string): Arm[] {
  const arms: Arm[] = ["base", "canon", "specialist"];
  return arms
    .map((arm) => ({ arm, key: seedKey(`${seed}:${arm}`), tie: arms.indexOf(arm) }))
    .sort((a, b) => a.key - b.key || a.tie - b.tie)
    .map((entry) => entry.arm);
}

/**
 * Row 2761's blind panel: judges see anonymous A/B/C answers (the order is derived from a seed and is
 * recorded only in the result); the deterministic gate is the judge here. The specialist ships only when
 * it beats both other arms on pass rate and never loses to the base on a case the base passed.
 */
export function runPanel(cases: readonly PanelCase[], rules: readonly GateRule[], seed: string, judge: (blindAnswers: readonly string[]) => readonly number[] = (answers) => answers.map((answer) => (runGate(rules, answer).passed ? 1 : 0))): PanelResult {
  const pass: Record<Arm, number> = { base: 0, canon: 0, specialist: 0 };
  const wins: Record<Arm, number> = { base: 0, canon: 0, specialist: 0 };
  let regression = false;
  const order: Arm[][] = [];
  cases.forEach((panelCase, index) => {
    const arms = seededOrder(`${seed}:${index}`);
    order.push(arms);
    const scores = judge(arms.map((arm) => panelCase.answers[arm]));
    arms.forEach((arm, position) => {
      pass[arm] += scores[position] ?? 0;
    });
    const best = Math.max(...scores);
    arms.forEach((arm, position) => {
      if ((scores[position] ?? 0) === best && best > 0) wins[arm] += 1;
    });
    const byArm = Object.fromEntries(arms.map((arm, position) => [arm, scores[position] ?? 0])) as Record<Arm, number>;
    if (byArm.base > byArm.specialist) regression = true;
  });
  const n = Math.max(1, cases.length);
  const passRate = { base: pass.base / n, canon: pass.canon / n, specialist: pass.specialist / n };
  const ships = passRate.specialist > passRate.base && passRate.specialist >= passRate.canon && !regression;
  return {
    order,
    passRate,
    wins,
    ships,
    reason: ships ? "The specialist beats the base and is at least as good as the canon-only arm, with no case where the base did better." : regression ? "The base did better than the specialist on at least one case." : "The specialist does not clearly beat the base.",
  };
}

/** Row 2719: keep the cases a base model solves between a pass-rate band. */
export function difficultyBand(cases: ReadonlyArray<{ question: string; passes: number; runs: number }>, band: { min: number; max: number }): string[] {
  return cases.filter((entry) => entry.runs > 0 && entry.passes / entry.runs >= band.min && entry.passes / entry.runs <= band.max).map((entry) => entry.question);
}

/** Row 2721: a synthetic-data round beyond the third needs external information. */
export function mayStartRound(round: number, externalInfoAdded: boolean): { allowed: boolean; reason: string } {
  if (round <= 3) return { allowed: true, reason: "Rounds 1-3 are allowed." };
  return externalInfoAdded ? { allowed: true, reason: "The previous round added external information." } : { allowed: false, reason: "Round 4 and later need new external information (a tool result, a teacher answer or real data)." };
}

/** Row 2722: route a request to the specialist whose domain tag matches; null when none does. */
export function routeToSpecialist(specialists: ReadonlyArray<{ id: string; domains: readonly string[] }>, tag: string): string | null {
  const wanted = tag.trim().toLowerCase();
  return specialists.find((entry) => entry.domains.some((domain) => domain.toLowerCase() === wanted))?.id ?? null;
}

/** Canon pack from the user's material: headings and rule-like lines become the system prompt. */
export function buildCanon(name: string, documents: ReadonlyArray<{ path: string; text: string }>, maxChars = 4000): string {
  const lines: string[] = [];
  for (const doc of documents) {
    for (const raw of doc.text.split("\n")) {
      const line = raw.trim();
      if (/^#{1,3}\s/u.test(line) || /^[-*]\s+\S/u.test(line) || /\b(must|never|always|should|do not)\b/iu.test(line)) lines.push(line);
    }
  }
  const body = lines.join("\n").slice(0, maxChars);
  return `You are a specialist in ${name}. Follow this house material exactly; where it gives a rule, obey it.\n\n${body}`;
}

// ---------------------------------------------------------------------------------------------
// Rows 2718-2723: audited-gate enforcement, pass-rate measurement, composite judge export, round
// ledger, specialist registry and visible status text.
// ---------------------------------------------------------------------------------------------

/** A gate together with the audit that earned it the right to gate anything. Built only by `auditedGate`. */
export interface AuditedGate {
  readonly rules: readonly GateRule[];
  readonly audit: GateAudit;
}

const auditedGates = new WeakSet<object>();

/** Row 2718: runs the gold audit; only a usable result is registered as attachable. */
export function auditedGate(rules: readonly GateRule[], gold: GoldSet, limits?: Parameters<typeof auditGate>[2]): AuditedGate {
  const gate: AuditedGate = { rules, audit: auditGate(rules, gold, limits) };
  if (gate.audit.usable) auditedGates.add(gate);
  return gate;
}

/** Row 2718: the only way to attach a gate to a training filter or best-of-N selection. Throws for an unaudited or failed gate. */
export function requireAuditedGate(gate: AuditedGate): AuditedGate {
  if (!auditedGates.has(gate)) throw new Error(`The gate is not attachable: ${gate.audit.usable ? "it was not built by auditedGate" : gate.audit.reason}`);
  return gate;
}

/** Receipt line for an audit: both rates are always present. */
export function auditReceipt(audit: GateAudit): { falsePositiveRate: number | null; falseNegativeRate: number | null; usable: boolean; reason: string } {
  return { falsePositiveRate: Number.isNaN(audit.falsePositiveRate) ? null : audit.falsePositiveRate, falseNegativeRate: Number.isNaN(audit.falseNegativeRate) ? null : audit.falseNegativeRate, usable: audit.usable, reason: audit.reason };
}

/** Row 2718: training-data filter. Refuses an unaudited gate; the result carries the audit receipt. */
export function filterTrainingData<T extends { answer: string }>(gate: AuditedGate, examples: readonly T[]): { kept: T[]; dropped: T[]; receipt: ReturnType<typeof auditReceipt> } {
  requireAuditedGate(gate);
  const kept: T[] = [];
  const dropped: T[] = [];
  for (const example of examples) (runGate(gate.rules, example.answer).passed ? kept : dropped).push(example);
  return { kept, dropped, receipt: auditReceipt(gate.audit) };
}

/** Row 2718: best-of-N selection among candidates. Refuses an unaudited gate; null when none passes. */
export function selectBestOfN(gate: AuditedGate, candidates: readonly string[]): { answer: string | null; index: number; receipt: ReturnType<typeof auditReceipt> } {
  requireAuditedGate(gate);
  const index = candidates.findIndex((candidate) => runGate(gate.rules, candidate).passed);
  return { answer: index < 0 ? null : candidates[index]!, index, receipt: auditReceipt(gate.audit) };
}

/** Row 2719: run the verifier k times per question on a base model; returns the pass counts. */
export async function measurePassRates(args: { call: ModelCall; system: string; rules: readonly GateRule[]; questions: readonly string[]; runs: number }): Promise<Array<{ question: string; passes: number; runs: number }>> {
  const out: Array<{ question: string; passes: number; runs: number }> = [];
  for (const question of args.questions) {
    let passes = 0;
    for (let run = 0; run < args.runs; run += 1) {
      const answer = (await args.call([{ role: "system", content: args.system }, { role: "user", content: question }], { temperature: 0.7 })).trim();
      if (runGate(args.rules, answer).passed) passes += 1;
    }
    out.push({ question, passes, runs: args.runs });
  }
  return out;
}

/** Row 2719: the dataset receipt records the band and the kept counts. */
export function bandReceipt(cases: ReadonlyArray<{ question: string; passes: number; runs: number }>, band: { min: number; max: number }): { band: { min: number; max: number }; total: number; kept: number; tooEasy: number; tooHard: number; keptQuestions: string[] } {
  const keptQuestions = difficultyBand(cases, band);
  const rate = (entry: { passes: number; runs: number }) => (entry.runs > 0 ? entry.passes / entry.runs : 0);
  return {
    band,
    total: cases.length,
    kept: keptQuestions.length,
    tooEasy: cases.filter((entry) => entry.runs > 0 && rate(entry) > band.max).length,
    tooHard: cases.filter((entry) => entry.runs > 0 && rate(entry) < band.min).length,
    keptQuestions,
  };
}

export interface CompositeReport {
  readonly weights: Record<string, number>;
  readonly threshold: number;
  readonly single: Record<string, { falsePositiveRate: number; falseNegativeRate: number }>;
  readonly composite: { falsePositiveRate: number; falseNegativeRate: number };
  readonly beatsEverySingleGateOnFalsePositives: boolean;
}

export interface ExportedJudge {
  readonly kind: "orvlet.composite-judge";
  readonly version: 1;
  readonly weights: Record<string, number>;
  readonly threshold: number;
  readonly gates: ReadonlyArray<{ id: string; rules: readonly GateRule[] }>;
}

/**
 * Row 2720: weights fitted on the gold set, the acceptance threshold chosen as the lowest one that keeps the
 * composite false-positive rate minimal, and the composite's rates reported against each single gate.
 */
export function fitCompositeReport(gates: ReadonlyArray<{ id: string; rules: readonly GateRule[] }>, gold: GoldSet): { report: CompositeReport; judgeExport: ExportedJudge } {
  const fitted = fitCompositeGate(gates, gold);
  const candidates = [...new Set([...gold.good, ...gold.bad].map((answer) => fitted.judge(answer)))].filter((score) => score > 0).sort((a, b) => a - b);
  const rates = (threshold: number) => ({
    fp: gold.bad.filter((answer) => fitted.judge(answer) >= threshold).length / Math.max(1, gold.bad.length),
    fn: gold.good.filter((answer) => fitted.judge(answer) < threshold).length / Math.max(1, gold.good.length),
  });
  let threshold = 1;
  let best = { fp: Infinity, fn: Infinity };
  for (const candidate of candidates.length > 0 ? candidates : [1]) {
    const r = rates(candidate);
    if (r.fp < best.fp || (r.fp === best.fp && r.fn < best.fn)) {
      best = r;
      threshold = candidate;
    }
  }
  const single: CompositeReport["single"] = {};
  for (const gate of gates) {
    single[gate.id] = {
      falsePositiveRate: gold.bad.filter((answer) => runGate(gate.rules, answer).passed).length / Math.max(1, gold.bad.length),
      falseNegativeRate: gold.good.filter((answer) => !runGate(gate.rules, answer).passed).length / Math.max(1, gold.good.length),
    };
  }
  const composite = { falsePositiveRate: best.fp, falseNegativeRate: best.fn };
  return {
    report: {
      weights: fitted.weights,
      threshold,
      single,
      composite,
      beatsEverySingleGateOnFalsePositives: Object.values(single).every((entry) => composite.falsePositiveRate < entry.falsePositiveRate),
    },
    judgeExport: { kind: "orvlet.composite-judge", version: 1, weights: fitted.weights, threshold, gates: gates.map((gate) => ({ id: gate.id, rules: gate.rules })) },
  };
}

/** Row 2720: load an exported judge (plain JSON, a few hundred bytes) and score answers with it. */
export function loadJudge(exported: ExportedJudge): (answer: string) => { accepted: boolean; score: number } {
  if (exported.kind !== "orvlet.composite-judge" || exported.version !== 1) throw new Error("Not a composite judge export.");
  const sum = Object.values(exported.weights).reduce((a, b) => a + b, 0);
  return (answer) => {
    const score = sum === 0 ? 0 : exported.gates.reduce((total, gate) => total + (exported.weights[gate.id] ?? 0) * (runGate(gate.rules, answer).passed ? 1 : 0), 0) / sum;
    return { accepted: score >= exported.threshold && score > 0, score };
  };
}

export type ExternalInfoKind = "tool_result" | "teacher_answer" | "real_data";

export interface RoundRecord {
  readonly round: number;
  readonly added: ReadonlyArray<{ kind: ExternalInfoKind; count: number; note?: string }>;
  readonly externalItems: number;
}

/** Row 2721: ledger of self-improvement rounds. Round 4 and later are refused unless the previous round added external items. */
export class RoundLedger {
  private readonly rounds: RoundRecord[] = [];

  record(added: ReadonlyArray<{ kind: ExternalInfoKind; count: number; note?: string }>): RoundRecord {
    const entry: RoundRecord = { round: this.rounds.length + 1, added, externalItems: added.reduce((sum, item) => sum + Math.max(0, item.count), 0) };
    this.rounds.push(entry);
    return entry;
  }

  /** Check before starting the next round; throws when it is not allowed. */
  startNext(): { round: number; reason: string } {
    const round = this.rounds.length + 1;
    const verdict = mayStartRound(round, (this.rounds.at(-1)?.externalItems ?? 0) > 0);
    if (!verdict.allowed) throw new Error(verdict.reason);
    return { round, reason: verdict.reason };
  }

  report(): readonly RoundRecord[] {
    return this.rounds;
  }
}

export interface RegisteredSpecialist {
  readonly id: string;
  readonly domains: readonly string[];
  readonly answer: (question: string) => Promise<string>;
}

/** Row 2722: small per-domain specialists behind one interface; unmatched tags go to the fallback. */
export class SpecialistRegistry {
  private readonly specialists: RegisteredSpecialist[] = [];

  constructor(private readonly fallback: (question: string) => Promise<string>) {}

  register(specialist: RegisteredSpecialist): void {
    if (this.specialists.some((entry) => entry.id === specialist.id)) throw new Error(`A specialist named ${specialist.id} is already registered.`);
    this.specialists.push(specialist);
  }

  list(): ReadonlyArray<{ id: string; domains: readonly string[] }> {
    return this.specialists.map(({ id, domains }) => ({ id, domains }));
  }

  async ask(domainTag: string, question: string): Promise<{ routedTo: string; answer: string }> {
    const id = routeToSpecialist(this.specialists, domainTag);
    const target = this.specialists.find((entry) => entry.id === id);
    return target ? { routedTo: target.id, answer: await target.answer(question) } : { routedTo: "fallback", answer: await this.fallback(question) };
  }
}

/** Row 2722: measured comparison of the routed set against one model given the same questions; the gate is the judge. */
export async function compareRoutedToDense(args: {
  registry: SpecialistRegistry;
  dense: (question: string) => Promise<string>;
  cases: ReadonlyArray<{ domain: string; question: string; rules: readonly GateRule[] }>;
}): Promise<{ routed: number; dense: number; perDomain: Record<string, { routed: number; dense: number; n: number }>; n: number }> {
  const perDomain: Record<string, { routed: number; dense: number; n: number }> = {};
  let routed = 0;
  let dense = 0;
  for (const entry of args.cases) {
    const viaRouter = await args.registry.ask(entry.domain, entry.question);
    const viaDense = await args.dense(entry.question);
    const r = runGate(entry.rules, viaRouter.answer).passed ? 1 : 0;
    const d = runGate(entry.rules, viaDense).passed ? 1 : 0;
    routed += r;
    dense += d;
    const bucket = (perDomain[entry.domain] ??= { routed: 0, dense: 0, n: 0 });
    bucket.routed += r;
    bucket.dense += d;
    bucket.n += 1;
  }
  return { routed, dense, perDomain, n: args.cases.length };
}

/**
 * Row 2723: the text shown with a domain answer. The status is always the first line; a failed or
 * unverifiable answer is never presented with the word verified as its status.
 */
export function presentAnswer(args: { label: AnswerLabel; answer: string; failed?: readonly string[] }): string {
  const status = args.label === "verified" ? "Status: verified (passed every audited rule)" : args.label === "failed" ? `Status: failed (broke: ${(args.failed ?? []).join(", ") || "attempts exhausted"}); do not rely on this answer` : "Status: unverifiable (no audited gate applies); not checked";
  return `${status}\n\n${args.answer}`;
}
