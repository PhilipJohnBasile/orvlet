/** Out-of-family judge agreement check (row 2731). */
export const DEFAULT_JUDGE_DELTA_ALARM = 1.5;

export interface JudgeAgreement { n: number; meanDelta: number; alarm: boolean; threshold: number }

/** Compares primary-judge and other-family-judge scores on the same cases; alarms when |mean delta| exceeds the threshold. */
export function judgeAgreement(primary: readonly number[], otherFamily: readonly number[], threshold = DEFAULT_JUDGE_DELTA_ALARM): JudgeAgreement {
  if (primary.length !== otherFamily.length || primary.length === 0) throw new Error("Judge score lists must be the same non-zero length.");
  const meanDelta = primary.reduce((s, p, i) => s + (p - (otherFamily[i] ?? 0)), 0) / primary.length;
  return { n: primary.length, meanDelta, alarm: Math.abs(meanDelta) > threshold, threshold };
}

/** Deterministic subset of case ids for the second judge (every k-th). */
export function auditSubset<T>(cases: readonly T[], fraction = 0.25): T[] {
  const step = Math.max(1, Math.round(1 / fraction));
  return cases.filter((_, i) => i % step === 0);
}

/** The family of a `provider/model` id: its first letters, so `qwen3-8b` and `Qwen2.5-7B` are both `qwen`. */
export function judgeModelFamily(modelRef: string): string {
  const model = modelRef.slice(modelRef.indexOf("/") + 1).toLowerCase().replace(/^[^a-z]+/u, "");
  return /^[a-z]+/u.exec(model)?.[0] ?? model;
}

/** Id suffix of the audit-judge score rows kept beside a judge's own scores. */
export const AUDIT_SCORER_SUFFIX = "::audit";

export interface JudgeAgreementLine extends JudgeAgreement {
  scorerId: string;
  scorerName: string;
  auditModel: string;
}
