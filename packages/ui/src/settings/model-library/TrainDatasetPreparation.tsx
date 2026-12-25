/** Preparation UI projects Main's review; only Main owns source bytes and accepted snapshots. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { DatasetAssemblyPlan, DatasetAssemblyReview, DatasetMapping, DatasetSourceInspection, PreparedDatasetView } from "@orvlet/shared/train-and-export";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";

const initialPlan: DatasetAssemblyPlan = { sources: [], mode: "automatic", seed: 42, validPercent: 10, testPercent: 10, createMissingHoldouts: true, excludedRows: [] };
const fields: Record<DatasetMapping["format"], string[]> = { text: ["text"], chat: ["messages", "tools", "context"], completions: ["prompt", "completion", "context"], preference: ["prompt", "chosen", "rejected", "context"] };
const optional = new Set(["tools", "context"]);
function mappingFor(format: DatasetMapping["format"], columns: string[]): DatasetMapping {
  return Object.fromEntries([["format", format], ...fields[format].filter((key) => !optional.has(key)).map((key) => [key, columns.includes(key) ? key : ""])]) as DatasetMapping;
}
export function TrainDatasetPreparation({ call, disabled, onPrepared, onInvalidate, initialSourcePath, onSourceConsumed }: {
  call: TrainCall; disabled: boolean; onPrepared: (prepared: PreparedDatasetView) => void; onInvalidate: () => void;
  /** A completed, locally verified catalog download selected explicitly by the user. */
  initialSourcePath?: string; onSourceConsumed?: (path: string) => void;
}) {
  const platform = usePlatform();
  const [plan, setPlan] = useState<DatasetAssemblyPlan>(initialPlan);
  const [inspections, setInspections] = useState<DatasetSourceInspection[]>([]);
  const [review, setReview] = useState<DatasetAssemblyReview>();
  const [previousReviewId, setPreviousReviewId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const revision = useRef(0);
  const observedInitialSourcePath = useRef<string | undefined>(undefined);
  const attemptedInitialSourcePath = useRef<string | undefined>(undefined);
  useEffect(() => () => { revision.current++; }, []);
  const change = (next: DatasetAssemblyPlan, exclusionsOnly = false) => {
    revision.current++; onInvalidate(); setError(undefined);
    if (exclusionsOnly) setPreviousReviewId(review?.id ?? previousReviewId);
    else { setPreviousReviewId(undefined); next = { ...next, excludedRows: [] }; setReview(undefined); }
    setPlan(next);
  };
  const run = useCallback(async (work: () => Promise<void>) => { onInvalidate(); setBusy(true); setError(undefined); try { await work(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); } }, [onInvalidate]);
  const locked = busy || disabled;
  const inspectAndAdd = useCallback(async (path: string) => {
    if (plan.sources.some((source) => source.path === path)) throw new Error("This source is already selected.");
    const version = ++revision.current;
    setReview(undefined);
    setPreviousReviewId(undefined);
    setPlan((current) => ({ ...current, excludedRows: [] }));
    const result = await call({ op: "inspectDatasetSource", path });
    if (revision.current !== version) return;
    if (!result.sourceInspection) throw new Error("No source inspection was returned.");
    const source = result.sourceInspection;
    setInspections((current) => [...current, source]);
    setPlan((current) => current.sources.some((item) => item.path === path) ? current : {
      ...current,
      sources: [...current.sources, { path, split: "train", mapping: mappingFor("text", source.columns) }],
    });
  }, [call, plan.sources]);
  const add = () => run(async () => {
    const path = await platform.selectFile();
    if (!path) return;
    await inspectAndAdd(path);
  });
  // Row 2799: benchmark or held-out files whose text must not appear in the training rows.
  const addBenchmark = () => run(async () => {
    const path = await platform.selectFile();
    if (!path) return;
    if ((plan.contaminationSources ?? []).some((item) => item.path === path)) throw new Error("This benchmark file is already selected.");
    const result = await call({ op: "inspectDatasetSource", path });
    if (!result.sourceInspection) throw new Error("No source inspection was returned.");
    const format = plan.sources[0]?.mapping.format ?? "text";
    change({ ...plan, contaminationSources: [...(plan.contaminationSources ?? []), { path, mapping: mappingFor(format, result.sourceInspection.columns) }] });
  });
  useEffect(() => {
    if (!initialSourcePath) {
      observedInitialSourcePath.current = undefined;
      attemptedInitialSourcePath.current = undefined;
      return;
    }
    if (observedInitialSourcePath.current !== initialSourcePath) {
      observedInitialSourcePath.current = initialSourcePath;
      revision.current++;
      onInvalidate();
      setError(undefined);
      setReview(undefined);
      setPreviousReviewId(undefined);
      setPlan((current) => ({ ...current, excludedRows: [] }));
    }
    if (locked || attemptedInitialSourcePath.current === initialSourcePath) return;
    attemptedInitialSourcePath.current = initialSourcePath;
    void run(() => inspectAndAdd(initialSourcePath)).finally(() => onSourceConsumed?.(initialSourcePath));
  }, [initialSourcePath, inspectAndAdd, locked, onInvalidate, onSourceConsumed, run]);
  const currentReview = review && previousReviewId === undefined;
  const reviewNow = () => run(async () => {
    onInvalidate(); const version = revision.current;
    const result = await call({ op: "reviewDatasetAssembly", plan, ...(previousReviewId ? { previousReviewId } : {}) });
    if (revision.current !== version) return;
    if (!result.assemblyReview) throw new Error("No assembly review was returned.");
    setReview(result.assemblyReview); setPreviousReviewId(undefined);
  });
  const prepare = () => run(async () => {
    if (!review?.ok || !currentReview) return;
    const version = revision.current;
    const result = await call({ op: "prepareDatasetAssembly", reviewId: review.id });
    if (revision.current !== version) return;
    if (!result.preparedDataset) throw new Error("No prepared dataset was returned.");
    onPrepared(result.preparedDataset);
  });
  return <section className="space-y-3 rounded border border-border p-3" data-testid="dataset-preparation">
    <div className="text-ui-sm font-medium">Prepare training data</div>
    <p className="text-ui-xs text-foreground-subtle">Add CSV, TSV, JSON, JSONL or Parquet files. Map their columns, review errors and independent splits, then prepare an immutable dataset for this job.</p>
    <Button size="sm" variant="outline" disabled={locked || plan.sources.length >= 16} onClick={() => void add()}>Add source file…</Button>
    {plan.sources.map((source, index) => <div key={source.path} className="space-y-2 rounded bg-muted p-2">
      <div className="flex items-center gap-2 text-ui-xs"><span className="min-w-0 flex-1 break-all">{index + 1}. {source.path} · {inspections[index]?.rows} rows</span>
        <Button size="sm" variant="ghost" disabled={locked} onClick={() => { setInspections(inspections.filter((_, i) => i !== index)); change({ ...plan, sources: plan.sources.filter((_, i) => i !== index) }); }}>Remove</Button></div>
      <Choice label={`Format for source ${index + 1}`} value={source.mapping.format} disabled={locked} values={["text", "chat", "completions", "preference"]} onChange={(format) => change({ ...plan, sources: plan.sources.map((s, i) => i === index ? { ...s, mapping: mappingFor(format as DatasetMapping["format"], inspections[index]!.columns) } : s) })} />
      <div className="flex flex-wrap gap-2">{fields[source.mapping.format].map((key) => <Choice key={key} label={`${key} column for source ${index + 1}`} value={(source.mapping as unknown as Record<string, string>)[key] ? `column:${(source.mapping as unknown as Record<string, string>)[key]}` : "__none__"} disabled={locked}
        values={["__none__", ...inspections[index]!.columns.map((name) => `column:${name}`)]} onChange={(selected) => {
          const column = selected === "__none__" ? "__none__" : selected.slice(7);
          const mapping = { ...source.mapping } as unknown as Record<string, string>;
          if (selected === "__none__" && optional.has(key)) delete mapping[key]; else mapping[key] = selected === "__none__" ? "" : column;
          change({ ...plan, sources: plan.sources.map((s, i) => i === index ? { ...s, mapping: mapping as unknown as DatasetMapping } : s) });
        }} />)}</div>
      {plan.mode === "assigned" ? <Choice label={`Split for source ${index + 1}`} value={source.split} disabled={locked} values={["train", "valid", "test"]} onChange={(split) => change({ ...plan, sources: plan.sources.map((s, i) => i === index ? { ...s, split: split as typeof s.split } : s) })} /> : null}
      {inspections[index]?.preview.map((row) => <pre key={row.row} className="max-h-20 overflow-auto whitespace-pre-wrap text-ui-xs">Row {row.row}: {row.text}</pre>)}
    </div>)}
    {plan.sources.length ? <>
      <Choice label="Split ownership" value={plan.mode} values={["automatic", "assigned"]} disabled={locked} onChange={(mode) => change({ ...plan, mode: mode as DatasetAssemblyPlan["mode"] })} />
      <div className="flex flex-wrap gap-2">{(["seed", "validPercent", "testPercent"] as const).map((key) => <label key={key} className="text-ui-xs">{key === "validPercent" ? "Validation %" : key === "testPercent" ? "Test %" : "Split seed"}<Input aria-label={key} type="number" className="w-28" disabled={locked} value={plan[key]} onChange={(event) => change({ ...plan, [key]: Number(event.target.value) })} /></label>)}</div>
      <Choice label="Duplicate check" value={plan.duplicateCheck ? (plan.duplicateCheck.near === undefined ? "exact" : plan.duplicateCheck.near === 0.9 ? "exact + near 90%" : "exact + near 80%") : "off"} disabled={locked} values={["off", "exact", "exact + near 90%", "exact + near 80%"]}
        onChange={(value) => { const { duplicateCheck: _removed, ...rest } = plan; change(value === "off" ? rest : { ...rest, duplicateCheck: value === "exact" ? {} : { near: value.endsWith("90%") ? 0.9 : 0.8 } }); }} />
      <div className="space-y-1 text-ui-xs" data-testid="dataset-benchmark-files">
        <Button size="sm" variant="outline" disabled={locked || (plan.contaminationSources?.length ?? 0) >= 8} onClick={() => void addBenchmark()}>Add benchmark or held-out file…</Button>
        {(plan.contaminationSources ?? []).map((item) => <div key={item.path} className="flex items-center gap-2"><span className="truncate">{item.path}</span>
          <Button size="sm" variant="ghost" disabled={locked} onClick={() => { const { contaminationSources: _list, ...rest } = plan; const left = (plan.contaminationSources ?? []).filter((entry) => entry.path !== item.path); change(left.length ? { ...rest, contaminationSources: left } : rest); }}>Remove</Button></div>)}
      </div>
      {plan.mode === "assigned" ? <label className="flex gap-2 text-ui-xs"><input type="checkbox" disabled={locked} checked={plan.createMissingHoldouts} onChange={(event) => change({ ...plan, createMissingHoldouts: event.target.checked })} />Create missing holdouts from training input groups</label> : null}
      <Button size="sm" variant="outline" disabled={locked} onClick={() => void reviewNow()}>Review assembly</Button>
    </> : null}
    {review ? <div className="space-y-2 text-ui-xs" data-testid="dataset-assembly-review">
      <p>{currentReview ? "Reviewed" : "Review required after exclusions"}: {review.counts.train} training · {review.counts.valid} validation · {review.counts.test} independent test · {review.excluded} excluded</p>
      {review.problems.map((problem) => <p key={problem} className="text-destructive">{problem}</p>)}
      {review.issues.map((issue) => <label key={`${issue.rowId}:${issue.message}`} className="flex items-start gap-2"><input type="checkbox" disabled={locked} checked={plan.excludedRows.includes(issue.rowId)} onChange={(event) => change({ ...plan, excludedRows: event.target.checked ? [...new Set([...plan.excludedRows, issue.rowId])] : plan.excludedRows.filter((id) => id !== issue.rowId) }, true)} /><span>Exclude source {issue.source + 1}, row {issue.row}: {issue.message}</span></label>)}
      {plan.excludedRows.length ? <p>Selected exclusions: {plan.excludedRows.map((id) => { const [source, row] = id.split(":"); return `source ${Number(source) + 1} row ${row}`; }).join(", ")}. <Button size="sm" variant="ghost" disabled={locked} onClick={() => change({ ...plan, excludedRows: [] }, true)}>Clear exclusions</Button></p> : null}
      {review.preview.map((row) => <pre key={row.rowId} className="max-h-20 overflow-auto whitespace-pre-wrap">{row.split}: {row.text}</pre>)}
      <Button size="sm" disabled={locked || !review.ok || !currentReview} onClick={() => void prepare()}>Prepare and use dataset</Button>
    </div> : null}
    {busy ? <p className="text-ui-xs text-foreground-subtle">Processing local data…</p> : null}
    {error ? <p role="alert" className="text-ui-xs text-destructive">{error}</p> : null}
  </section>;
}
function Choice({ label, value, values, disabled, onChange }: { label: string; value: string; values: string[]; disabled: boolean; onChange: (value: string) => void }) {
  return <label className="flex flex-col gap-1 text-ui-xs">{label}<Select value={value} disabled={disabled} onValueChange={onChange}><SelectTrigger aria-label={label} className="w-52"><SelectValue /></SelectTrigger><SelectContent>{values.map((item) => <SelectItem key={item} value={item}>{item === "__none__" ? "Not mapped" : item.startsWith("column:") ? item.slice(7) : item}</SelectItem>)}</SelectContent></Select></label>;
}
