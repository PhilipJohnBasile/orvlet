/**
 * Held-out human labels versus coded values (specs/qualitative-research-coding.md, "Human labels
 * and agreement"). Pure statistics over already coded items: per-code agreement, Cohen's kappa,
 * confusion tables, confidence calibration and uncompared labels. Model self-confidence is never
 * ground truth; these labels are the only comparison.
 */
import {
  ABSTAIN_VALUE,
  RESEARCH_CODING_CALIBRATION_CONFIDENCE,
  type ResearchCodingLabel,
  type ResearchCodingEntry,
} from "./research-coding.js";

export interface LabelComparison {
  item: string;
  code: string;
  value: string;
  rater: string;
  coded: string;
  agreed: boolean;
  confidence: number;
}

export interface UncomparedLabel {
  item: string;
  code: string;
  value: string;
  rater: string;
  reason: "item-failed" | "code-abstained";
}

export interface CodeAgreement {
  code: string;
  labelled: number;
  compared: number;
  agreed: number;
  agreement: number | null;
  kappa: number | null;
  confusion: Record<string, Record<string, number>>;
  uncompared: UncomparedLabel[];
}

export interface CalibrationBand {
  compared: number;
  agreed: number;
  agreement: number | null;
}

export interface CodingLabelAgreement {
  labels: number;
  raters: string[];
  codes: CodeAgreement[];
  calibration: { confidenceAtLeast: number; high: CalibrationBand; below: CalibrationBand };
  unknown: ResearchCodingLabel[];
  comparisons: LabelComparison[];
}

function band(entries: readonly LabelComparison[]): CalibrationBand {
  const compared = entries.length;
  const agreed = entries.filter((entry) => entry.agreed).length;
  return { compared, agreed, agreement: compared > 0 ? agreed / compared : null };
}

/**
 * Cohen's kappa over compared pairs (observed agreement corrected for the values' marginal
 * distributions). `null` when it is undefined (a single value on both sides).
 */
export function cohensKappa(pairs: readonly { label: string; coded: string }[]): number | null {
  const compared = pairs.length;
  if (compared === 0) return null;
  const labels = new Map<string, number>();
  const codes = new Map<string, number>();
  let agreed = 0;
  for (const pair of pairs) {
    labels.set(pair.label, (labels.get(pair.label) ?? 0) + 1);
    codes.set(pair.coded, (codes.get(pair.coded) ?? 0) + 1);
    if (pair.label === pair.coded) agreed += 1;
  }
  const observed = agreed / compared;
  let expected = 0;
  for (const [value, count] of labels) expected += (count / compared) * ((codes.get(value) ?? 0) / compared);
  if (expected === 1) return null;
  return (observed - expected) / (1 - expected);
}

/**
 * Compares every label whose item and code exist with the coded value. Labels on failed or
 * abstained items are listed as uncompared with the reason; unknown item or code ids are returned
 * separately and ignored. Disagreements between raters are kept (every label is compared).
 */
export function compareCodingLabels(input: {
  labels: readonly ResearchCodingLabel[];
  items: readonly ResearchCodingEntry[];
  codes: readonly { id: string }[];
}): CodingLabelAgreement {
  const byId = new Map(input.items.map((item) => [item.id, item]));
  const codeIds = new Set(input.codes.map((code) => code.id));
  const unknown: ResearchCodingLabel[] = [];
  const comparisons: LabelComparison[] = [];
  const uncomparedByCode = new Map<string, UncomparedLabel[]>();
  const labelledByCode = new Map<string, number>();
  const raters = new Set<string>();
  for (const label of input.labels) {
    const item = byId.get(label.item);
    if (!item || !codeIds.has(label.code)) {
      unknown.push(label);
      continue;
    }
    raters.add(label.rater);
    labelledByCode.set(label.code, (labelledByCode.get(label.code) ?? 0) + 1);
    const pushUncompared = (reason: UncomparedLabel["reason"]) => {
      const list = uncomparedByCode.get(label.code) ?? [];
      list.push({ item: label.item, code: label.code, value: label.value, rater: label.rater, reason });
      uncomparedByCode.set(label.code, list);
    };
    if (item.status !== "coded" || item.codes === null) {
      pushUncompared("item-failed");
      continue;
    }
    const codedValue = item.codes[label.code];
    if (!codedValue || codedValue.value === ABSTAIN_VALUE) {
      pushUncompared("code-abstained");
      continue;
    }
    comparisons.push({
      item: label.item,
      code: label.code,
      value: label.value,
      rater: label.rater,
      coded: codedValue.value,
      agreed: codedValue.value === label.value,
      confidence: codedValue.confidence,
    });
  }
  const codes: CodeAgreement[] = input.codes.map((code) => {
    const compared = comparisons.filter((entry) => entry.code === code.id);
    const labelled = labelledByCode.get(code.id) ?? 0;
    const agreed = compared.filter((entry) => entry.agreed).length;
    const confusion: Record<string, Record<string, number>> = {};
    for (const entry of compared) {
      const row = (confusion[entry.value] ??= {});
      row[entry.coded] = (row[entry.coded] ?? 0) + 1;
    }
    return {
      code: code.id,
      labelled,
      compared: compared.length,
      agreed,
      agreement: compared.length > 0 ? agreed / compared.length : null,
      kappa: cohensKappa(compared.map((entry) => ({ label: entry.value, coded: entry.coded }))),
      confusion,
      uncompared: uncomparedByCode.get(code.id) ?? [],
    };
  });
  return {
    labels: input.labels.length,
    raters: [...raters].sort(),
    codes,
    calibration: {
      confidenceAtLeast: RESEARCH_CODING_CALIBRATION_CONFIDENCE,
      high: band(comparisons.filter((entry) => entry.confidence >= RESEARCH_CODING_CALIBRATION_CONFIDENCE)),
      below: band(comparisons.filter((entry) => entry.confidence < RESEARCH_CODING_CALIBRATION_CONFIDENCE)),
    },
    unknown,
    comparisons,
  };
}
