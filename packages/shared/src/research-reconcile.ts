/**
 * Dataset reconciliation review (specs/qualitative-research-coding.md, "Reconciliation"): proposed
 * deduplication groups and dataset joins over decoded datasets. Everything here is a proposal for
 * a person to review — no row is deleted, merged or written back. Pure: the CLI reads and hashes
 * the files and records `originalsUnchanged`. The schema and the decoder are re-exported so the
 * CLI has one import.
 */
import {
  RESEARCH_RECONCILE_PAIR_BUDGET,
  type NormalizeRule,
  type ResearchReconcile,
} from "./research-reconcile-schema.js";

export * from "./research-reconcile-schema.js";
export * from "./research-reconcile-decode.js";

export function applyNormalize(value: string, rules: readonly NormalizeRule[]): string {
  let out = value;
  for (const rule of rules) {
    if (rule === "trim") out = out.trim();
    else if (rule === "lowercase") out = out.toLowerCase();
    else if (rule === "collapseWhitespace") out = out.replace(/\s+/gu, " ").trim();
    else if (rule === "digitsOnly") out = out.replace(/\D/gu, "");
    else if (rule === "stripPunctuation") out = out.replace(/[^\p{L}\p{N}\s]/gu, "");
  }
  return out;
}

/** Character trigrams with edge padding and Dice coefficient similarity. */
export function trigramSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const grams = (value: string) => {
    const padded = ` ${value} `;
    const set = new Set<string>();
    for (let index = 0; index + 3 <= padded.length; index += 1) set.add(padded.slice(index, index + 3));
    return set;
  };
  const left = grams(a);
  const right = grams(b);
  if (left.size === 0 || right.size === 0) return a === b ? 1 : 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

export type ColumnType = "number" | "text" | "empty" | "mixed";

export function columnType(values: readonly string[]): ColumnType {
  let numbers = 0;
  let texts = 0;
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed === "") continue;
    if (Number.isFinite(Number(trimmed)) && trimmed !== "") numbers += 1;
    else texts += 1;
  }
  if (numbers === 0 && texts === 0) return "empty";
  if (texts === 0) return "number";
  if (numbers === 0) return "text";
  return "mixed";
}

export interface DedupeGroup {
  kind: "exact" | "normalized" | "near";
  key: string;
  rows: number[];
  evidence: string;
  review: boolean;
}

export interface JoinPair {
  kind: "exact" | "normalized";
  left: number;
  right: number;
}

export interface JoinAmbiguity {
  side: "left" | "right";
  row: number;
  matches: number[];
}

export interface JoinColumnMapping {
  left: string;
  right: string;
  sameName: boolean;
  leftType: ColumnType;
  rightType: ColumnType;
  typeMismatch: boolean;
}

export interface JoinReport {
  id: string;
  left: { dataset: string; column: string };
  right: { dataset: string; column: string };
  matched: JoinPair[];
  ambiguous: JoinAmbiguity[];
  unmatchedLeft: number[];
  unmatchedRight: number[];
  columns: {
    leftOnly: string[];
    rightOnly: string[];
    shared: string[];
    mapped: JoinColumnMapping[];
  };
}

export interface DedupeReport {
  dataset: string;
  keys: string[];
  normalize: NormalizeRule[];
  groups: DedupeGroup[];
  nearTruncated: boolean;
}

export interface ReconcileAnalysis {
  dedupe: DedupeReport[];
  joins: JoinReport[];
}

interface DatasetView {
  id: string;
  columns: string[];
  rows: Record<string, string>[];
}

function keyOf(row: Record<string, string>, keys: readonly string[]): string {
  return keys.map((key) => row[key] ?? "").join("\u0000");
}

function readable(value: string): string {
  return value.split("\u0000").join(" | ");
}

/**
 * Proposes deduplication groups and join review for decoded datasets. Groups and pairs are
 * proposals only: nothing is written, merged or deleted here.
 */
export function analyzeReconcile(input: {
  datasets: readonly DatasetView[];
  input: Pick<ResearchReconcile, "dedupe" | "joins">;
}): ReconcileAnalysis {
  const byId = new Map(input.datasets.map((dataset) => [dataset.id, dataset]));
  const dedupe: DedupeReport[] = [];
  for (const rule of input.input.dedupe) {
    const dataset = byId.get(rule.dataset);
    if (!dataset) continue;
    const normalize = rule.normalize ?? [];
    const groups: DedupeGroup[] = [];
    const byRaw = new Map<string, number[]>();
    const byNormalized = new Map<string, number[]>();
    dataset.rows.forEach((row, index) => {
      const rowNumber = index + 1;
      const raw = keyOf(row, rule.keys);
      (byRaw.get(raw) ?? byRaw.set(raw, []).get(raw)!).push(rowNumber);
      const normalized = applyNormalize(readable(raw), normalize);
      (byNormalized.get(normalized) ?? byNormalized.set(normalized, []).get(normalized)!).push(rowNumber);
    });
    for (const [key, rows] of byRaw) {
      if (rows.length > 1) {
        groups.push({ kind: "exact", key: readable(key), rows: [...rows], evidence: `identical key ${JSON.stringify(readable(key))}`, review: false });
      }
    }
    for (const [key, rows] of byNormalized) {
      if (rows.length < 2) continue;
      const raws = [...new Set(rows.map((row) => readable(keyOf(dataset.rows[row - 1]!, rule.keys))))];
      if (raws.length < 2) continue;
      groups.push({
        kind: "normalized",
        key,
        rows: [...rows],
        evidence: `same key only after normalization: ${raws.map((raw) => JSON.stringify(raw)).join(", ")}`,
        review: true,
      });
    }
    let nearTruncated = false;
    if (rule.near && rule.near.minSimilarity < 1) {
      const column = rule.near.column;
      const seenPairs = new Set<string>();
      const parent = new Map<number, number>();
      const find = (node: number): number => {
        let root = node;
        while (parent.get(root) !== undefined && parent.get(root) !== root) root = parent.get(root)!;
        parent.set(node, root);
        return root;
      };
      const covered = new Set(groups.flatMap((group) => group.rows.map((row) => `${row}`)));
      const indexed = new Map<string, number[]>();
      const values = dataset.rows.map((row, index) => ({ row: index + 1, value: (row[column] ?? "").trim().toLowerCase() }));
      for (const { row, value } of values) {
        const padded = ` ${value} `;
        for (let index = 0; index + 3 <= padded.length; index += 1) {
          const gram = padded.slice(index, index + 3);
          const list = indexed.get(gram) ?? [];
          if (list.length === 0) indexed.set(gram, list);
          list.push(row);
        }
      }
      let comparisons = 0;
      const pairEvi = new Map<string, string>();
      for (const rows of indexed.values()) {
        for (let a = 0; a < rows.length; a += 1) {
          for (let b = a + 1; b < rows.length; b += 1) {
            const left = Math.min(rows[a]!, rows[b]!);
            const right = Math.max(rows[a]!, rows[b]!);
            const pairKey = `${left}\u0000${right}`;
            if (seenPairs.has(pairKey)) continue;
            seenPairs.add(pairKey);
            comparisons += 1;
            if (comparisons > RESEARCH_RECONCILE_PAIR_BUDGET) {
              nearTruncated = true;
              break;
            }
            const leftValue = values[left - 1]!.value;
            const rightValue = values[right - 1]!.value;
            if (leftValue === rightValue) continue;
            const leftKey = applyNormalize(readable(keyOf(dataset.rows[left - 1]!, rule.keys)), normalize);
            const rightKey = applyNormalize(readable(keyOf(dataset.rows[right - 1]!, rule.keys)), normalize);
            if (leftKey === rightKey) continue;
            const similarity = trigramSimilarity(leftValue, rightValue);
            if (similarity < rule.near.minSimilarity) continue;
            const evidence = `${JSON.stringify(values[left - 1]!.value)} ≈ ${JSON.stringify(values[right - 1]!.value)} (similarity ${similarity.toFixed(2)})`;
            pairEvi.set(pairKey, evidence);
            const leftRoot = find(left);
            const rightRoot = find(right);
            if (leftRoot !== rightRoot) parent.set(leftRoot, rightRoot);
          }
        }
        if (nearTruncated) break;
      }
      const components = new Map<number, number[]>();
      for (const { row } of values) {
        if (covered.has(`${row}`)) continue;
        const root = find(row);
        (components.get(root) ?? components.set(root, []).get(root)!).push(row);
      }
      for (const rows of components.values()) {
        if (rows.length < 2) continue;
        const sorted = [...rows].sort((a, b) => a - b);
        const evidence = sorted
          .slice(0, -1)
          .map((row, index) => pairEvi.get(`${row}\u0000${sorted[index + 1]}`) ?? "")
          .filter(Boolean)
          .join("; ");
        groups.push({
          kind: "near",
          key: sorted.map((row) => (dataset.rows[row - 1]![column] ?? "").trim()).join(" ≈ "),
          rows: sorted,
          evidence: evidence || `similarity at least ${rule.near.minSimilarity}`,
          review: true,
        });
      }
    }
    dedupe.push({ dataset: rule.dataset, keys: rule.keys, normalize, groups, nearTruncated });
  }

  const joins: JoinReport[] = [];
  for (const rule of input.input.joins) {
    const left = byId.get(rule.left.dataset);
    const right = byId.get(rule.right.dataset);
    if (!left || !right) continue;
    const normalize = rule.normalize ?? [];
    const leftColumn = rule.left.column;
    const rightColumn = rule.right.column;
    const leftByKey = new Map<string, number[]>();
    const rightByKey = new Map<string, number[]>();
    left.rows.forEach((row, index) => {
      const key = applyNormalize(row[leftColumn] ?? "", normalize);
      (leftByKey.get(key) ?? leftByKey.set(key, []).get(key)!).push(index + 1);
    });
    right.rows.forEach((row, index) => {
      const key = applyNormalize(row[rightColumn] ?? "", normalize);
      (rightByKey.get(key) ?? rightByKey.set(key, []).get(key)!).push(index + 1);
    });
    const matched: JoinPair[] = [];
    const ambiguous: JoinAmbiguity[] = [];
    const matchedLeft = new Set<number>();
    const matchedRight = new Set<number>();
    for (const [key, leftRows] of leftByKey) {
      const rightRows = rightByKey.get(key);
      if (!rightRows) continue;
      for (const leftRow of leftRows) {
        for (const rightRow of rightRows) {
          const rawEqual = (left.rows[leftRow - 1]![leftColumn] ?? "") === (right.rows[rightRow - 1]![rightColumn] ?? "");
          matched.push({ kind: rawEqual ? "exact" : "normalized", left: leftRow, right: rightRow });
          matchedLeft.add(leftRow);
          matchedRight.add(rightRow);
        }
        if (rightRows.length > 1) ambiguous.push({ side: "left", row: leftRow, matches: [...rightRows] });
      }
      if (leftRows.length > 1) {
        for (const rightRow of rightRows) ambiguous.push({ side: "right", row: rightRow, matches: [...leftRows] });
      }
    }
    const leftColumns = new Set(left.columns);
    const rightColumns = new Set(right.columns);
    const shared = left.columns.filter((column) => rightColumns.has(column));
    const canonical = (name: string) => name.toLowerCase().replace(/[\s_-]+/gu, "");
    const rightByCanonical = new Map(right.columns.map((column) => [canonical(column), column]));
    const mapped: JoinColumnMapping[] = [];
    for (const column of left.columns) {
      const same = rightColumns.has(column) ? column : rightByCanonical.get(canonical(column));
      if (same === undefined) continue;
      const leftType = columnType(left.rows.map((row) => row[column] ?? ""));
      const rightType = columnType(right.rows.map((row) => row[same] ?? ""));
      mapped.push({
        left: column,
        right: same,
        sameName: same === column,
        leftType,
        rightType,
        typeMismatch: leftType !== rightType,
      });
    }
    joins.push({
      id: rule.id,
      left: { dataset: rule.left.dataset, column: leftColumn },
      right: { dataset: rule.right.dataset, column: rightColumn },
      matched,
      ambiguous,
      unmatchedLeft: left.rows.map((_, index) => index + 1).filter((row) => !matchedLeft.has(row)),
      unmatchedRight: right.rows.map((_, index) => index + 1).filter((row) => !matchedRight.has(row)),
      columns: {
        leftOnly: left.columns.filter((column) => !rightColumns.has(column)),
        rightOnly: right.columns.filter((column) => !leftColumns.has(column)),
        shared,
        mapped,
      },
    });
  }
  return { dedupe, joins };
}
