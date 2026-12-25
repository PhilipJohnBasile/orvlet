import { useEffect, useState } from "react";
import { PREFERENCE_CURATION_MAX_PAIRS, type PreparedDatasetView } from "@orvlet/shared/train-and-export";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { TrainCall } from "./trainCall.js";
import { usePreferenceCuration } from "./usePreferenceCuration.js";
export function TrainPreferenceCuration({ call, disabled, onInvalidate, onPrepared, onBusyChange }: {
  call: TrainCall; disabled: boolean; onBusyChange?: (busy: boolean) => void; onInvalidate: () => void; onPrepared: (value: PreparedDatasetView) => void;
}) {
  const [importText, setImportText] = useState("");
  const c = usePreferenceCuration(call, onInvalidate, onPrepared);
  useEffect(() => { onBusyChange?.(c.busy); }, [c.busy, onBusyChange]);
  useEffect(() => () => { onBusyChange?.(false); }, [onBusyChange]);
  const locked = disabled || c.busy;
  return <section className="space-y-3 rounded border border-border p-3" data-testid="preference-curation">
    <h3 className="text-ui-sm font-medium">Curate preference pairs</h3>
    <p className="text-ui-xs text-foreground-subtle">Author human chosen/rejected labels from material you own or are explicitly licensed to use. This declaration is your attestation, not a license certification. No chat history is imported.</p>
    <fieldset disabled={locked} className="space-y-3">
      <details className="space-y-2 text-ui-xs"><summary>Import prompt/chosen/rejected JSONL</summary>
        <p>Paste up to 128 pairs (1 MiB). Import replaces the editable pairs and clears review. Your rights declaration stays unchanged; imported metadata grants no permission.</p>
        <Textarea aria-label="Preference JSONL import" value={importText} maxLength={1048576} onChange={(e) => setImportText(e.target.value)} />
        <Button size="sm" variant="outline" onClick={() => c.importPairs(importText)}>Import JSONL into draft</Button>
      </details>
      <label className="block text-ui-xs">Dataset name<Input aria-label="Preference dataset name" value={c.draft.name} maxLength={120} onChange={(e) => c.change({ ...c.draft, name: e.target.value })} /></label>
      <div className="flex gap-4 text-ui-xs">{(["owned", "licensed"] as const).map((authority) => <label key={authority}><input type="radio" name="preference-rights" checked={c.draft.rights.authority === authority} onChange={() => c.change({ ...c.draft, rights: { ...c.draft.rights, authority } })} />{authority === "owned" ? "I own this material" : "Explicitly licensed material"}</label>)}</div>
      {(["reference", "reviewer", ...(c.draft.rights.authority === "licensed" ? ["license"] as const : [])] as const).map((key) => <label key={key} className="block text-ui-xs">{key === "reference" ? "Source / rights reference" : key === "reviewer" ? "Human reviewer" : "License text or identifier"}<Input aria-label={`Preference ${key}`} value={c.draft.rights[key] ?? ""} onChange={(e) => c.change({ ...c.draft, rights: { ...c.draft.rights, [key]: e.target.value } })} /></label>)}
      {c.draft.pairs.map((pair, index) => <div className="space-y-2 rounded bg-muted p-2" key={index}>
        <div className="text-ui-xs font-medium">Pair {index + 1}</div>
        {(["prompt", "chosen", "rejected"] as const).map((key) => <label key={key} className="block text-ui-xs">{key}<Textarea aria-label={`Pair ${index + 1} ${key}`} value={pair[key]} maxLength={32768} onChange={(e) => c.change({ ...c.draft, pairs: c.draft.pairs.map((item, i) => i === index ? { ...item, [key]: e.target.value } : item) })} /></label>)}
        <Button size="sm" variant="outline" onClick={() => c.change({ ...c.draft, pairs: c.draft.pairs.map((item, i) => i === index ? { ...item, chosen: item.rejected, rejected: item.chosen } : item) })}>Swap chosen and rejected for pair {index + 1}</Button>
        <Button size="sm" variant="ghost" disabled={c.draft.pairs.length === 1} onClick={() => c.change({ ...c.draft, pairs: c.draft.pairs.filter((_, i) => i !== index) })}>Remove pair {index + 1}</Button>
      </div>)}
      <Button size="sm" variant="outline" disabled={c.draft.pairs.length >= PREFERENCE_CURATION_MAX_PAIRS} onClick={() => c.change({ ...c.draft, pairs: [...c.draft.pairs, { prompt: "", chosen: "", rejected: "" }] })}>Add preference pair</Button>
      <Button size="sm" variant="outline" onClick={c.showPreview}>Preview exact pairs</Button>
      {c.preview ? <div className="space-y-2" data-testid="preference-preview">
        {c.draft.pairs.map((pair, index) => <pre key={index} className="whitespace-pre-wrap break-words text-ui-xs">{JSON.stringify({ pair: index + 1, ...pair }, null, 2)}</pre>)}
        <label className="flex gap-2 text-ui-xs"><input type="checkbox" checked={c.reviewed} onChange={(e) => c.acknowledge(e.target.checked)} />I reviewed every pair, its chosen/rejected order and the rights declaration.</label>
      </div> : null}
      <Button size="sm" disabled={!c.preview || !c.reviewed} onClick={() => void c.save()}>Save immutable preference snapshot</Button>
    </fieldset>
    <Button size="sm" variant="outline" disabled={locked} onClick={() => void c.list()}>Reload saved preference snapshots</Button>
    {c.saved.map((item) => <div key={item.id} className="text-ui-xs">{item.name} · {item.pairs} pairs <Button size="sm" variant="ghost" disabled={locked} onClick={() => void c.load(item.id)}>Load {item.name}</Button></div>)}
    {c.snapshot ? <div className="space-y-2 text-ui-xs">
      <p className="break-all">Saved source SHA-256: {c.snapshot.sourceSHA256}</p>
      <Button size="sm" variant="outline" disabled={locked} onClick={() => void c.exportSource()}>Export saved preference JSONL…</Button>
      <Button size="sm" variant="outline" disabled={locked || !c.preview || !c.reviewed} onClick={() => void c.reviewAssembly()}>Review preference splits for DPO</Button>
    </div> : null}
    {c.assembly ? <div className="space-y-2 text-ui-xs" data-testid="preference-splits">
      <p>{c.assembly.counts.train} training · {c.assembly.counts.valid} validation · {c.assembly.counts.test} independent test. Fixed 80/10/10 input-group split; seed 42.</p>
      {[...c.assembly.problems, ...c.assembly.issues.map((issue) => `Row ${issue.row}: ${issue.message}`)].map((message, i) => <p key={i} className="text-destructive">{message}</p>)}
      <Button size="sm" disabled={locked || !c.assembly.ok || !c.reviewed} onClick={() => void c.prepare()}>Prepare preference dataset for this job</Button>
    </div> : null}
    {c.busy ? <p className="text-ui-xs">Processing local preference data…</p> : null}
    {c.error ? <p role="alert" className="text-ui-xs text-destructive">{c.error}</p> : null}
  </section>;
}
