/** Dataset-build gate (row 2736): each row keeps at least 10 completion tokens after prompt masking. */
export const MIN_COMPLETION_TOKENS = 10;
export interface MaskedRow { id: string; totalTokens: number; promptTokens: number }
export interface DatasetGateResult { ok: boolean; offenders: { id: string; completionTokens: number }[]; reason: string }

export function checkCompletionLengths(rows: readonly MaskedRow[], min = MIN_COMPLETION_TOKENS): DatasetGateResult {
  const offenders = rows.map((r) => ({ id: r.id, completionTokens: r.totalTokens - r.promptTokens })).filter((r) => !(r.completionTokens >= min));
  return offenders.length === 0 ? { ok: true, offenders, reason: "Every row keeps enough completion tokens." }
    : { ok: false, offenders, reason: `${offenders.length} row(s) keep fewer than ${min} completion tokens after masking (first: ${offenders[0]?.id}); the dataset is refused.` };
}
