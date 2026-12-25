/**
 * Train → Model Studio → Blind panel (specs/model-studio-blind-panel-row2734.md, row 2734): the Engine answers held-out
 * prompts as the base model, as the base model with written instructions, and with the adapter. The answers show under
 * shuffled labels; the person ranks them and marks invented facts. Which model wrote which answer is revealed only after
 * submitting, and only a passing panel marks the adapter shipped.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { BLIND_PANEL_LABELS, describeBlindPanel, type BlindPanelRecord, type PanelLabel, type TrainingAdapterView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

type Marks = Record<string, { ranks: Partial<Record<PanelLabel, number>>; fabrications: Partial<Record<PanelLabel, boolean>> }>;
const ARM_NAMES = { base: "Base model", prompted_base: "Prompted base", adapter: "Adapter" } as const;

export function TrainStudioBlindPanel({ adapters: shown, call, disabled }: { adapters: readonly TrainingAdapterView[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  // Adapters made after the card loaded (an RL run, a fine-tune) are picked up when the list is opened.
  const [fresh, setFresh] = useState<readonly TrainingAdapterView[] | undefined>(undefined);
  const adapters = fresh ?? shown;
  const reloadAdapters = () => void call({ op: "state" }).then((r) => { if (r.state) setFresh(r.state.adapters); }).catch(() => undefined);
  const [adapterId, setAdapterId] = useState("");
  const [prompts, setPrompts] = useState("");
  const [system, setSystem] = useState("Answer briefly and only with facts you are sure of.");
  const [panels, setPanels] = useState<readonly BlindPanelRecord[]>([]);
  const [marks, setMarks] = useState<Marks>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listBlindPanels" }); setPanels(r.blindPanels ?? []); }, [call]);
  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);
  useEffect(() => { void call({ op: "state" }).then((r) => { if (r.state) setFresh(r.state.adapters); }).catch(() => undefined); }, [call, shown.length]);
  const latest = panels[0];
  const open = latest?.state === "awaiting_judgement" ? latest : undefined;
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await action(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(false); }
  };
  const start = () => run(async () => {
    const r = await call({ op: "startBlindPanel", adapterId, promptsPath: prompts, promptedSystem: system, count: 6, maxTokens: 160, seed: 11 });
    if (!r.ok) throw new Error(r.error ?? "The panel did not start.");
    setMarks({});
    setPanels(r.blindPanels ?? []);
  });
  const complete = open !== undefined && open.items.every((item) => BLIND_PANEL_LABELS.every((label) => marks[item.promptId]?.ranks[label] !== undefined));
  const submit = () => run(async () => {
    if (!open) return;
    const judgements = open.items.map((item) => ({
      promptId: item.promptId,
      ranks: Object.fromEntries(BLIND_PANEL_LABELS.map((label) => [label, marks[item.promptId]?.ranks[label] ?? 3])) as Record<PanelLabel, number>,
      fabrications: Object.fromEntries(BLIND_PANEL_LABELS.map((label) => [label, marks[item.promptId]?.fabrications[label] ? 1 : 0])) as Record<PanelLabel, number>,
    }));
    const r = await call({ op: "submitBlindPanel", panelId: open.id, judgements });
    if (!r.ok) throw new Error(r.error ?? "The ranking was not accepted.");
    setPanels(r.blindPanels ?? []);
    await refresh();
  });
  const setRank = (promptId: string, label: PanelLabel, rank: number) =>
    setMarks((current) => ({ ...current, [promptId]: { ranks: { ...current[promptId]?.ranks, [label]: rank }, fabrications: current[promptId]?.fabrications ?? {} } }));
  const setFab = (promptId: string, label: PanelLabel, on: boolean) =>
    setMarks((current) => ({ ...current, [promptId]: { ranks: current[promptId]?.ranks ?? {}, fabrications: { ...current[promptId]?.fabrications, [label]: on } } }));
  return (
    <div className="space-y-2" data-testid="train-blind-panel">
      <div className="text-ui-sm font-medium text-foreground">Blind panel before shipping an adapter</div>
      <p className="text-ui-xs text-foreground-subtle">The Orvlet Engine answers held-out prompts three ways: the base model, the base model with written instructions, and the adapter. You rank the answers without knowing which is which and mark anything invented. An adapter ships only if it beats the prompted base with no invented facts.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Adapter
          <Select value={toSelectValue(adapterId)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setAdapterId(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Panel adapter" onFocus={reloadAdapters} onMouseDown={reloadAdapters}>
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose an adapter</SelectItem>
            {adapters.map((item) => <SelectItem value={item.record.id} key={item.record.id}>{item.record.id}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <Button type="button" size="sm" variant="outline" data-testid="train-blind-panel-prompts" onClick={() => void platform.selectFile().then((path) => { if (path) setPrompts(path); })}>{prompts ? prompts.split("/").at(-1) : "Choose held-out prompts…"}</Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || !adapterId || !prompts || !system.trim()} data-testid="train-blind-panel-start" onClick={() => void start()}>
          {busy && !open ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Prepare panel
        </Button>
      </div>
      <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Instructions for the prompted base
        <Textarea value={system} aria-label="Prompted base instructions" rows={2} onChange={(event) => setSystem(event.target.value)} />
      </label>
      {open ? (
        <div className="space-y-3" data-testid="train-blind-panel-open">
          {open.items.map((item) => (
            <div key={item.promptId} className="space-y-1 rounded border border-border p-2" data-testid="train-blind-panel-item">
              <div className="text-ui-sm font-medium text-foreground">{item.prompt}</div>
              {BLIND_PANEL_LABELS.map((label) => (
                <div key={label} className="flex flex-wrap items-start gap-2 text-ui-xs text-foreground">
                  <span className="w-5 font-semibold">{label}</span>
                  <span className="min-w-0 flex-1 whitespace-pre-wrap" data-testid={`train-blind-panel-answer-${label}`}>{item.answers[label] || "(no answer)"}</span>
                  <Input value={marks[item.promptId]?.ranks[label] ?? ""} inputMode="numeric" aria-label={`Rank of answer ${label} for ${item.promptId}`} className="w-14" placeholder="Rank" onChange={(event) => { const value = Number(event.target.value); if (value >= 1 && value <= 3) setRank(item.promptId, label, value); }} />
                  <label className="flex items-center gap-1"><Checkbox checked={marks[item.promptId]?.fabrications[label] === true} aria-label={`Answer ${label} for ${item.promptId} invents facts`} onCheckedChange={(on) => setFab(item.promptId, label, on === true)} />Invents facts</label>
                </div>
              ))}
            </div>
          ))}
          <p className="text-ui-xs text-foreground-subtle">Rank each prompt's three answers 1 (best), 2 and 3, each once.</p>
          <Button type="button" size="sm" variant="outline" disabled={busy || !complete} data-testid="train-blind-panel-submit" onClick={() => void submit()}>Submit ranking</Button>
        </div>
      ) : null}
      {latest?.state === "judged" ? (
        <div className="space-y-1" data-testid="train-blind-panel-result" data-can-ship={String(latest.result?.canShip ?? false)} data-adapter={latest.adapterId}>
          <ul className="space-y-0.5 text-ui-xs text-foreground">{describeBlindPanel(latest).map((line) => <li key={line}>{line}</li>)}</ul>
          <ul className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-blind-panel-reveal">
            {latest.items.map((item) => <li key={item.promptId}>{item.promptId}: {BLIND_PANEL_LABELS.map((label) => `${label} = ${item.arms ? ARM_NAMES[item.arms[label]] : "?"}`).join(", ")}</li>)}
          </ul>
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
