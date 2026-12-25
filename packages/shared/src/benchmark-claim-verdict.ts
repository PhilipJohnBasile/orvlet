/**
 * Replays a frozen benchmark claim rule on raw receipts and renders verdict history
 * (specs/benchmark-claims.md, "Verification" and "Corrections"). Pure: callers pass file text and
 * the SHA-256 of the bytes they read.
 */
import {
  benchmarkClaimEvidenceSchema,
  benchmarkClaimLockSchema,
  benchmarkClaimRegistrationSchema,
  type BenchmarkClaimExclusionRule,
  type BenchmarkClaimMetric,
  type BenchmarkClaimRegistration,
  type BenchmarkClaimVerdict,
  type BenchmarkClaimVerdictRecord,
} from "./benchmark-claims.js";
import { orvletEngineBenchmarkReceiptSchema, type OrvletEngineBenchmarkReceipt } from "./orvlet-engine-runtime.js";

export interface BenchmarkClaimFile {
  readonly text: string;
  readonly sha256: string;
}

export interface BenchmarkClaimEvaluationInput {
  readonly registration: BenchmarkClaimFile | null;
  readonly lockText: string | null;
  readonly evidenceText: string | null;
  /** Every file in `receipts/`, keyed by the hash in its file name. */
  readonly receipts: ReadonlyMap<string, BenchmarkClaimFile>;
  /** Every recorded verdict, so receipts it named cannot be dropped silently afterwards. */
  readonly recordedVerdicts?: readonly { readonly name: string; readonly receiptSha256: readonly string[] }[];
  /** Files in `verdicts/` that are not verdict records. */
  readonly recordProblems?: readonly string[];
  readonly now: Date;
}

export interface BenchmarkClaimEvaluation {
  readonly verdict: BenchmarkClaimVerdict;
  readonly reasons: readonly string[];
  /** The median of the included runs; null when the verdict is invalid or there are no samples. */
  readonly value: number | null;
  readonly includedSamples: number;
  readonly registrationSha256: string | null;
  readonly receiptSha256: readonly string[];
  readonly registration: BenchmarkClaimRegistration | null;
}

type Run = OrvletEngineBenchmarkReceipt["runs"][number];

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function metricOf(run: Run, metric: BenchmarkClaimMetric): number | null {
  const value = run[metric];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function covers(rule: BenchmarkClaimExclusionRule, run: Run, index: number): boolean {
  return rule.kind === "followUp" ? run.followUp === true : index < rule.count;
}

function invalid(reasons: string[], partial: Partial<BenchmarkClaimEvaluation> = {}): BenchmarkClaimEvaluation {
  return { registrationSha256: null, receiptSha256: [], registration: null, ...partial, verdict: "invalid", reasons, value: null, includedSamples: 0 };
}

export function evaluateBenchmarkClaim(input: BenchmarkClaimEvaluationInput): BenchmarkClaimEvaluation {
  const reasons: string[] = [];
  if (!input.registration) return invalid(["The registration is missing."]);
  const lock = input.lockText === null ? null : benchmarkClaimLockSchema.safeParse(parseJson(input.lockText));
  const parsed = benchmarkClaimRegistrationSchema.safeParse(parseJson(input.registration.text));
  if (!parsed.success) return invalid(["The registration is not a valid frozen rule."], { registrationSha256: input.registration.sha256 });
  const registration = parsed.data;
  const base = { registrationSha256: input.registration.sha256, registration };
  if (!lock?.success) reasons.push("The registration lock is missing or unreadable, so the rule cannot be shown to be frozen.");
  else {
    if (lock.data.registrationSha256 !== input.registration.sha256) {
      reasons.push(`The registration was edited after it was frozen (sha256 ${input.registration.sha256} does not match the lock's ${lock.data.registrationSha256}).`);
    }
    if (Date.parse(registration.registeredAt) !== Date.parse(lock.data.recordedAt)) {
      reasons.push(`The registration is backdated: registeredAt ${registration.registeredAt} differs from the recorded time ${lock.data.recordedAt}.`);
    }
  }
  const registeredAt = Date.parse(registration.registeredAt);
  if (registeredAt > input.now.getTime()) reasons.push(`The registration time ${registration.registeredAt} is in the future.`);

  const evidence = input.evidenceText === null ? null : benchmarkClaimEvidenceSchema.safeParse(parseJson(input.evidenceText));
  if (!evidence?.success) return invalid([...reasons, "The evidence list is missing or invalid."], base);

  const claimReceipts: { sha256: string; receipt: OrvletEngineBenchmarkReceipt }[] = [];
  const controlReceipts = new Map<string, OrvletEngineBenchmarkReceipt[]>();
  const listed = new Set<string>();
  const controlIds = new Set(registration.controls.map((control) => control.id));
  const env = registration.environment;
  evidence.data.receipts.forEach((entry, index) => {
    const label = `Evidence entry ${index + 1}`;
    if (!entry.sha256) return void reasons.push(`Hash gap: ${label} has no SHA-256.`);
    if (listed.has(entry.sha256)) return void reasons.push(`${label} lists receipt ${entry.sha256} a second time.`);
    listed.add(entry.sha256);
    const file = input.receipts.get(entry.sha256);
    if (!file) return void reasons.push(`Receipt ${entry.sha256} is unavailable.`);
    if (file.sha256 !== entry.sha256) return void reasons.push(`Receipt ${entry.sha256} does not match its hash (the bytes hash to ${file.sha256}).`);
    const receipt = orvletEngineBenchmarkReceiptSchema.safeParse(parseJson(file.text));
    if (!receipt.success) return void reasons.push(`Receipt ${entry.sha256} is not a valid Orvlet Engine benchmark receipt.`);
    const created = Date.parse(receipt.data.createdAt);
    if (!Number.isFinite(created)) return void reasons.push(`Receipt ${entry.sha256} has no readable createdAt.`);
    if (created < registeredAt) reasons.push(`Receipt ${entry.sha256} was measured at ${receipt.data.createdAt}, before the rule was registered.`);
    const { machine, model, settings } = receipt.data;
    const mismatches: string[] = [];
    const expect = (field: string, wanted: unknown, actual: unknown) => {
      if (wanted !== undefined && wanted !== actual) mismatches.push(`${field} ${JSON.stringify(actual)} (declared ${JSON.stringify(wanted)})`);
    };
    expect("chip", env.chip, machine.chip);
    expect("memoryBytes", env.memoryBytes, machine.memoryBytes);
    expect("osVersion", env.osVersion, machine.osVersion);
    if (entry.role === "control") {
      if (!entry.controlId || !controlIds.has(entry.controlId)) return void reasons.push(`${label} names an undeclared control ${JSON.stringify(entry.controlId ?? null)}.`);
      const control = registration.controls.find((candidate) => candidate.id === entry.controlId)!;
      expect("model", control.modelId ?? env.modelId, model.id);
    } else {
      if (entry.controlId) return void reasons.push(`${label} is a claim receipt but names control ${entry.controlId}.`);
      expect("model", env.modelId, model.id);
      expect("model format", env.modelFormat, model.format);
      expect("promptTokens", env.promptTokens, settings.promptTokens);
      expect("maxTokens", env.maxTokens, settings.maxTokens);
      expect("temperature", env.temperature, settings.temperature);
    }
    if (mismatches.length > 0) return void reasons.push(`Receipt ${entry.sha256} does not match the declared environment: ${mismatches.join(", ")}.`);
    if (entry.role === "control") controlReceipts.set(entry.controlId!, [...(controlReceipts.get(entry.controlId!) ?? []), receipt.data]);
    else claimReceipts.push({ sha256: entry.sha256, receipt: receipt.data });
  });
  for (const name of input.receipts.keys()) {
    if (!listed.has(name)) reasons.push(`Hash gap: receipts/${name}.json is not in the evidence list.`);
  }
  if (claimReceipts.length === 0) reasons.push("There are no claim receipts.");
  for (const recorded of input.recordedVerdicts ?? []) {
    for (const sha256 of recorded.receiptSha256) {
      const file = input.receipts.get(sha256);
      if (!listed.has(sha256) || !file || file.sha256 !== sha256) {
        reasons.push(`A receipt named by a recorded verdict is missing: ${sha256} (from ${recorded.name}).`);
      }
    }
  }
  reasons.push(...(input.recordProblems ?? []));

  for (const control of registration.controls) {
    const runs = (controlReceipts.get(control.id) ?? []).flatMap((receipt) => receipt.runs);
    const value = median(runs.map((run) => metricOf(run, control.metric)).filter((entry): entry is number => entry !== null));
    if (value === null) reasons.push(`Control ${control.id} was not run.`);
    else if (control.direction === "atLeast" ? value < control.threshold : value > control.threshold) {
      reasons.push(`Control ${control.id} failed: median ${control.metric} ${value} is not ${control.direction} ${control.threshold}.`);
    }
  }

  for (const exclusion of evidence.data.exclusions ?? []) {
    const rule = registration.exclusions.find((candidate) => candidate.id === exclusion.ruleId);
    const target = claimReceipts.find((candidate) => candidate.sha256 === exclusion.sha256);
    const run = target?.receipt.runs[exclusion.runIndex];
    if (!rule) reasons.push(`Undeclared exclusion: rule ${exclusion.ruleId} is not in the registration.`);
    else if (!run || !covers(rule, run, exclusion.runIndex)) {
      reasons.push(`Undeclared exclusion: rule ${rule.id} does not cover run ${exclusion.runIndex} of receipt ${exclusion.sha256}.`);
    }
  }

  const receiptSha256 = evidence.data.receipts.flatMap((entry) => (entry.sha256 ? [entry.sha256] : []));
  if (reasons.length > 0) return invalid(reasons, { ...base, receiptSha256 });

  const samples: number[] = [];
  let missing = 0;
  for (const { receipt } of claimReceipts) {
    receipt.runs.forEach((run, index) => {
      if (registration.exclusions.some((rule) => covers(rule, run, index))) return;
      const value = metricOf(run, registration.metric);
      if (value === null) missing += 1;
      else samples.push(value);
    });
  }
  const notes = missing > 0 ? [`${missing} included runs have no ${registration.metric} value.`] : [];
  const value = median(samples);
  const result = { ...base, receiptSha256, value, includedSamples: samples.length };
  if (value === null || samples.length < registration.minimumSamples) {
    return { ...result, verdict: "inconclusive", reasons: [...notes, `${samples.length} samples remain after declared exclusions; the rule requires ${registration.minimumSamples}.`] };
  }
  const lead = registration.direction === "atLeast" ? value - registration.threshold : registration.threshold - value;
  const summary = `Median ${registration.metric} ${value} against ${registration.direction} ${registration.threshold} (margin ${registration.margin}) over ${samples.length} samples.`;
  const verdict: BenchmarkClaimVerdict = Math.abs(lead) <= registration.margin ? "inconclusive" : lead > 0 ? "supported" : "refuted";
  if (verdict === "refuted" && registration.controls.length === 0) {
    // A negative result is only believed from an instrument that has shown it can see a known effect (row 2363).
    return invalid(
      [`Unproven instrument: ${summary} The claim declares no control, so this negative result cannot be accepted. Register a control that measures a known effect on this machine.`],
      { ...base, receiptSha256 },
    );
  }
  return { ...result, verdict, reasons: [...notes, summary] };
}

export interface BenchmarkClaimRecordFile {
  /** The hash in the file name. */
  readonly nameSha256: string;
  /** The hash of the bytes read. */
  readonly sha256: string;
  readonly record: BenchmarkClaimVerdictRecord;
}

/** The claim, its frozen rule and every verdict record, corrections kept beside their originals. */
export function renderBenchmarkClaimHistory(
  registration: BenchmarkClaimRegistration,
  registrationSha256: string,
  records: readonly BenchmarkClaimRecordFile[],
): string {
  const rule = `median ${registration.metric} ${registration.direction} ${registration.threshold} (margin ${registration.margin}, at least ${registration.minimumSamples} samples)`;
  const lines = [
    `Claim ${registration.claimId}: ${registration.claim}`,
    `Frozen rule (registered ${registration.registeredAt}, sha256 ${registrationSha256}): ${rule}`,
    `Environment: ${Object.entries(registration.environment).map(([key, value]) => `${key}=${String(value)}`).join(", ")}`,
    `Declared exclusions: ${registration.exclusions.map((entry) => (entry.kind === "followUp" ? `${entry.id} (follow-up runs)` : `${entry.id} (first ${entry.count} runs)`)).join(", ") || "none"}`,
    `Controls: ${registration.controls.map((entry) => `${entry.id} (median ${entry.metric} ${entry.direction} ${entry.threshold})`).join(", ") || "none"}`,
    "",
    records.length === 0 ? "No recorded verdicts." : "Recorded verdicts:",
  ];
  const successor = new Map<string, string>();
  for (const file of records) if (file.record.corrects) successor.set(file.record.corrects, file.sha256);
  records.forEach((file, index) => {
    const { record } = file;
    const value = record.value === null ? "no value" : `${registration.metric} ${record.value}`;
    const tags = [
      file.nameSha256 !== file.sha256 ? "TAMPERED: bytes do not match the file name" : null,
      successor.has(file.sha256) ? `CORRECTED by ${successor.get(file.sha256)}` : null,
    ].filter(Boolean);
    lines.push(`${index + 1}. ${record.verifiedAt} ${record.verdict}, ${value}, ${record.includedSamples} samples, sha256 ${file.sha256}${tags.length ? ` [${tags.join("; ")}]` : ""}`);
    if (record.corrects) {
      const previous = record.previousValue === null || record.previousValue === undefined ? "no value" : String(record.previousValue);
      lines.push(`   Corrects ${record.corrects}: originally ${record.previousVerdict ?? "unknown"} with ${previous}. Reason: ${record.reason ?? "none given"}`);
    }
  });
  return `${lines.join("\n")}\n`;
}
