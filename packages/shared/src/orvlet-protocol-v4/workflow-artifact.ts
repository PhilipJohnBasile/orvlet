/**
 * The workflow run's **arbitrary script value** (the value returned at the top, i.e. the `report(item)` item) → the model
 * or reader text rules: strings pass through; otherwise `JSON.stringify(v, null, 2)`; if stringify returns undefined or throws,
 * return `String(v)`; `undefined` returns `undefined` (the caller then treats the whole field as absent).
 *
 * The original contract was in contracts (dynamic-workflow-run.port.ts); at the time there were three consumers — the completion
 * notification `<result>` / `<reports>` (core), the runtime task item `resultText` (core, the
 * only source of TaskOutput), and `workflowRuns.reports[].preview` (v4 projects, the Results area
 * of the detail page) — the text given to them must be byte-identical. A fourth consumer appeared later: the shared
 * reducer for the `reports[].preview` contract moved down into the shared package (workflow-runs-reducer.ts), depending on the direction contracts → shared; this package
 * does not import contracts. The original contracts location keeps a re-export, and the core consumers are unchanged.
 *
 * There is no length limit here: the notification end truncates at 120k; the TaskOutput end is bounded by the artifact
 * budget and projection `maxReportPreviewLength`; the boundaries belong to their own layers.
 *
 * The value's form is unrestricted — record, number, string, boolean, array and null are all legal, so there is no `isRecord` gate
 * (the original implementation's legacy `Workflow`'s `output.response` was the cause of the schema test bug).
 */
export function serializeWorkflowArtifact(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  try {
    // JSON.stringify returns undefined for undefined / function / symbol, and throws on cyclic references —
    // In both cases fall back to String(value); never drop the whole value.
    const text = JSON.stringify(value, null, 2);
    return text === undefined ? String(value) : text;
  } catch {
    return String(value);
  }
}
