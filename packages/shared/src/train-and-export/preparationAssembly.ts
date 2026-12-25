import { DATASET_MAX_BYTES } from "./dataset.js";
import { DATASET_ISSUE_LIMIT, type DatasetAssemblyPlan, type DatasetPreparationIssue, type DecodedDatasetRow, type PreparedSplit } from "./preparation.js";
import { mapDatasetRow, normalizedTrainingInput } from "./preparationMapping.js";
import { findContaminatedRows, findDuplicateRows, trainingRowText } from "./datasetDuplicates.js";
export interface AssembledRow { rowId: string; source: number; row: number; value: Record<string, unknown>; input: string; split: PreparedSplit }
export interface AssembledDataset { rows: AssembledRow[]; issues: DatasetPreparationIssue[]; problems: string[]; counts: Record<PreparedSplit, number>; excluded: number }

function random(seed: number) { let state = seed; return () => { state = (state + 0x6d2b79f5) | 0; let x = Math.imul(state ^ (state >>> 15), state | 1); x ^= x + Math.imul(x ^ (x >>> 7), x | 61); return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }

/** Pure assembly. Exclusions never erase diagnostics and are bound to sources by Main's review. */
export function assembleDataset(plan: DatasetAssemblyPlan, sources: readonly (readonly DecodedDatasetRow[])[], referenceTexts: readonly string[] = []): AssembledDataset {
  const rows: AssembledRow[] = [];
  const issues: DatasetPreparationIssue[] = [];
  const problems: string[] = [];
  const exclusions = new Set(plan.excludedRows);
  const seen = new Set<string>();
  let excluded = 0;
  if (new Set(plan.sources.map((s) => s.mapping.format)).size !== 1) problems.push("Every source must map to the same training format.");
  const addIssue = (source: number, row: number, message: string) => {
    if (issues.length >= DATASET_ISSUE_LIMIT) throw new Error("More than 1,000 row issues. Repair the source files before reviewing again.");
    const rowId = `${source}:${row}`;
    if (!issues.some((issue) => issue.rowId === rowId && issue.message === message)) issues.push({ source, row, rowId, message, excluded: exclusions.has(rowId) });
  };
  for (const [source, decoded] of sources.entries()) for (const entry of decoded) {
    const rowId = `${source}:${entry.row}`;
    seen.add(rowId);
    let value: Record<string, unknown> | undefined;
    try {
      if (!entry.value) throw new Error(entry.error ?? "Not an object.");
      value = mapDatasetRow(entry.value, plan.sources[source]!.mapping);
    } catch (error) { addIssue(source, entry.row, error instanceof Error ? error.message : String(error)); }
    if (exclusions.has(rowId)) { excluded++; continue; }
    if (value) rows.push({ rowId, source, row: entry.row, value, input: normalizedTrainingInput(value), split: plan.sources[source]!.split });
  }
  if ([...exclusions].some((id) => !seen.has(id))) problems.push("An excluded row no longer exists in these sources.");
  const groups = new Map<string, AssembledRow[]>();
  for (const row of rows) { const group = groups.get(row.input) ?? []; group.push(row); groups.set(row.input, group); }
  if (plan.mode === "assigned") for (const group of groups.values()) {
    if (new Set(group.map((row) => row.split)).size > 1) for (const row of group) addIssue(row.source, row.row, "Normalized input also appears in another split; review and exclude conflicting rows.");
  }
  // Row 2799: duplicates and benchmark overlap are listed, never dropped; the user excludes rows explicitly.
  if (plan.duplicateCheck) {
    const checked = rows.map((row) => ({ rowId: row.rowId, text: trainingRowText(row.value) }));
    const byId = new Map(rows.map((row) => [row.rowId, row]));
    for (const finding of findDuplicateRows(checked, plan.duplicateCheck.near === undefined ? {} : { nearThreshold: plan.duplicateCheck.near })) {
      const row = byId.get(finding.rowId)!;
      addIssue(row.source, row.row, finding.kind === "exact" ? `Exact duplicate of row ${finding.of}.` : `Near-duplicate of row ${finding.of} (${Math.round(finding.similarity * 100)}% similar).`);
    }
  }
  if (referenceTexts.length) {
    const checked = rows.map((row) => ({ rowId: row.rowId, text: trainingRowText(row.value) }));
    const byId = new Map(rows.map((row) => [row.rowId, row]));
    for (const finding of findContaminatedRows(checked, referenceTexts)) {
      const row = byId.get(finding.rowId)!;
      addIssue(row.source, row.row, `Overlaps the benchmark or held-out files (${Math.round(finding.overlap * 100)}% of its 8-word runs, for example "${finding.sample}").`);
    }
  }
  const assign = (pool: AssembledRow[][], needValid: boolean, needTest: boolean) => {
    const next = random(plan.seed);
    const shuffled = [...pool].sort((a, b) => a[0]!.input < b[0]!.input ? -1 : a[0]!.input > b[0]!.input ? 1 : 0);
    for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]; }
    const valid = needValid ? Math.max(1, Math.floor(pool.length * plan.validPercent / 100)) : 0;
    const test = needTest ? Math.max(1, Math.floor(pool.length * plan.testPercent / 100)) : 0;
    if (pool.length <= valid + test) { problems.push("Not enough independent input groups to keep training and both holdouts. Add data or assign independent split files."); return; }
    shuffled.forEach((group, index) => { const split: PreparedSplit = index < valid ? "valid" : index < valid + test ? "test" : "train"; group.forEach((row) => { row.split = split; }); });
  };
  if (plan.mode === "automatic") assign([...groups.values()], true, true);
  else if (plan.createMissingHoldouts) {
    const needValid = !rows.some((row) => row.split === "valid");
    const needTest = !rows.some((row) => row.split === "test");
    if (needValid || needTest) assign([...groups.values()].filter((group) => group.every((row) => row.split === "train")), needValid, needTest);
  }
  if (rows.reduce((sum, row) => sum + new TextEncoder().encode(JSON.stringify(row.value)).byteLength + 1, 0) > DATASET_MAX_BYTES) problems.push("Mapped output exceeds 256 MiB.");
  const counts = { train: 0, valid: 0, test: 0 };
  for (const row of rows) counts[row.split]++;
  for (const split of ["train", "valid", "test"] as const) if (!counts[split]) problems.push(`The ${split} split is empty.`);
  return { rows, issues, problems, counts, excluded };
}
