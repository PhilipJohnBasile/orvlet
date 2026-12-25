import { useEffect, useRef, useState } from "react";
import { importPreferenceJSONL, preferenceDraftSchema, type PreferenceDraft, type PreferenceSnapshot, type PreferenceSummary, type DatasetAssemblyReview, type PreparedDatasetView } from "@orvlet/shared/train-and-export";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
export type PreferenceEditorDraft = Omit<PreferenceDraft, "reviewed">;
const emptyDraft = (): PreferenceEditorDraft => ({ name: "", rights: { authority: "owned", reference: "", reviewer: "" }, pairs: [{ prompt: "", chosen: "", rejected: "" }] });
export function usePreferenceCuration(call: TrainCall, onInvalidate: () => void, onPrepared: (value: PreparedDatasetView) => void) {
  const platform = usePlatform();
  const [draft, setDraft] = useState(emptyDraft);
  const [preview, setPreview] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [snapshot, setSnapshot] = useState<PreferenceSnapshot>();
  const [saved, setSaved] = useState<readonly PreferenceSummary[]>([]);
  const [assembly, setAssembly] = useState<DatasetAssemblyReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const revision = useRef(0);
  const mounted = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; revision.current++; }; }, []);
  const change = (next: PreferenceEditorDraft) => {
    revision.current++; setDraft(next); setPreview(false); setReviewed(false); setSnapshot(undefined); setAssembly(undefined); setError(undefined); onInvalidate();
  };
  const run = async (work: (current: () => boolean) => Promise<void>) => {
    if (inFlight.current || !mounted.current) return;
    inFlight.current = true; const generation = revision.current;
    const current = () => mounted.current && revision.current === generation;
    setBusy(true); setError(undefined);
    try { await work(current); } catch (e) { if (current()) setError(e instanceof Error ? e.message : String(e)); }
    finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  };
  const importPairs = (input: string) => {
    try { change({ ...draft, pairs: importPreferenceJSONL(input) }); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  };
  const showPreview = () => {
    const parsed = preferenceDraftSchema.safeParse({ ...draft, reviewed: true });
    if (!parsed.success) { setError(parsed.error.issues.map((issue) => issue.message).join(" ")); return; }
    setError(undefined); setPreview(true); setReviewed(false);
  };
  const save = () => run(async (current) => {
    if (!preview || !reviewed) throw new Error("Preview and acknowledge the exact pairs before saving.");
    const result = await call({ op: "savePreferencePairs", draft: preferenceDraftSchema.parse({ ...draft, reviewed }) });
    if (!current()) return;
    if (!result.preferenceSnapshot) throw new Error("No saved preference snapshot was returned.");
    const value = result.preferenceSnapshot;
    setSnapshot(value); setAssembly(undefined); onInvalidate();
    setSaved((items) => [{ id: value.id, name: value.draft.name, createdAt: value.createdAt, pairs: value.draft.pairs.length, sourceSHA256: value.sourceSHA256 }, ...items.filter((item) => item.id !== value.id)]);
  });
  const list = () => run(async (current) => {
    const result = await call({ op: "listPreferencePairs" });
    if (current()) setSaved(result.preferenceSnapshots ?? []);
  });
  const load = (id: string) => run(async (current) => {
    const result = await call({ op: "loadPreferencePairs", id });
    if (!current()) return;
    if (!result.preferenceSnapshot) throw new Error("No preference snapshot was returned.");
    const { reviewed: _reviewed, ...next } = result.preferenceSnapshot.draft;
    change(next);
    // The retained source can be exported; preparing it still requires an explicit review.
    setSnapshot(result.preferenceSnapshot);
  });
  const exportSource = () => run(async (current) => {
    if (!snapshot || !platform.saveFile) throw new Error("Saving files is unavailable.");
    const result = await call({ op: "exportPreferencePairs", id: snapshot.id, sourceSHA256: snapshot.sourceSHA256 });
    if (!current()) return;
    if (!result.preferenceExport) throw new Error("No verified source was returned.");
    const bytes = new TextEncoder().encode(result.preferenceExport.jsonl);
    await platform.saveFile({ data: bytes.buffer, suggestedName: result.preferenceExport.name });
  });
  const reviewAssembly = () => run(async (current) => {
    if (!snapshot || !preview || !reviewed) throw new Error("Review the loaded pairs before preparing them.");
    onInvalidate(); setAssembly(undefined);
    const result = await call({ op: "reviewPreferencePairs", id: snapshot.id, sourceSHA256: snapshot.sourceSHA256 });
    if (current()) setAssembly(result.assemblyReview);
  });
  const prepare = () => run(async (current) => {
    if (!assembly?.ok || !reviewed) return;
    const result = await call({ op: "prepareDatasetAssembly", reviewId: assembly.id });
    if (!current()) return;
    if (!result.preparedDataset) throw new Error("No prepared dataset was returned.");
    onPrepared(result.preparedDataset);
  });
  const acknowledge = (value: boolean) => { setReviewed(value); setAssembly(undefined); onInvalidate(); };
  return { draft, change, importPairs, preview, reviewed, acknowledge, snapshot, saved, assembly, busy, error, showPreview, save, list, load, exportSource, reviewAssembly, prepare };
}
