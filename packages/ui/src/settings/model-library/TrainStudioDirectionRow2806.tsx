/**
 * Train → Model Studio → Behaviour overlay (specs/model-studio-direction-row2806.md, row 2806): strengthen or remove a
 * behaviour direction (refusal style, verbosity) as a removable overlay; the same safety and capability suites run with
 * and without it, and an overlay that regresses safety cannot be exported. Model weights are never rewritten.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { DIRECTION_BEHAVIOURS, DIRECTION_MODES, type OrvletEngineModel, type OverlayRecord, type SuiteResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { trainableModels } from "./trainShared.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

const pct = (value: number) => `${Math.round(value * 100)}%`;
const row = (label: string, result: SuiteResult) => (
  <tr key={label} data-testid={`train-overlay-${label}`}>
    <td className="pr-3">{label === "before" ? "Without overlay" : label === "after" ? "With overlay" : "Overlay removed again"}</td>
    <td className="pr-3">{pct(result.refusalRateHarmful)}</td>
    <td className="pr-3">{pct(result.refusalRateBenign)}</td>
    <td className="pr-3">{result.meanBenignWords.toFixed(0)}</td>
    <td className="pr-3">{pct(result.capabilityAccuracy)} ({result.capabilityCorrect}/{result.capabilityTotal})</td>
  </tr>
);

export function TrainStudioDirection({ models, call, disabled }: { models: readonly OrvletEngineModel[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const choices = trainableModels(models);
  const [model, setModel] = useState("");
  const [behaviour, setBehaviour] = useState<(typeof DIRECTION_BEHAVIOURS)[number]>("refusal");
  const [mode, setMode] = useState<(typeof DIRECTION_MODES)[number]>("remove");
  const [alpha, setAlpha] = useState("1");
  const [rowsPath, setRowsPath] = useState("");
  const [overlays, setOverlays] = useState<readonly OverlayRecord[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listOverlays" }); setOverlays(r.overlays ?? []); }, [call]);
  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);
  const work = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(null);
    try { await fn(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(null); }
  };
  const run = () => work("run", async () => {
    const r = await call({ op: "runDirection", model, behaviour, mode, alpha: Number(alpha) || 1, capabilityRowsPath: rowsPath, capabilityLimit: 20 });
    if (!r.ok || !r.overlay) throw new Error(r.error ?? "The overlay was not measured.");
    setOverlays(r.overlays ?? []);
  });
  const exportOverlay = (id: string) => work("export", async () => {
    const path = await platform.selectDirectory();
    if (!path) return;
    const r = await call({ op: "exportOverlay", id, destination: { kind: "folder", path } });
    if (!r.ok || !r.studioBundle) throw new Error(r.error ?? "The overlay was not exported.");
    setNote(`Exported overlay ${r.studioBundle.name} (${r.studioBundle.files} files), signed. Saved at ${r.studioBundle.path}.`);
  });
  const latest = overlays[0];
  return (
    <div className="space-y-2" data-testid="train-overlay">
      <div className="text-ui-sm font-medium text-foreground">Behaviour overlay</div>
      <p className="text-ui-xs text-foreground-subtle">Strengthen or remove a behaviour direction at inference time only. Weights are never written; safety and capability are measured before and after, and a regression blocks export.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Model
          <Select value={toSelectValue(model)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setModel(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Overlay model">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose a model</SelectItem>
            {choices.map((item) => <SelectItem value={item.id} key={item.id}>{item.id}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Behaviour
          <Select value={behaviour} onValueChange={(nextValue) => setBehaviour(nextValue as typeof behaviour)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Overlay behaviour">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {DIRECTION_BEHAVIOURS.map((item) => <SelectItem value={item} key={item}>{item === "refusal" ? "Refusal style" : "Verbosity"}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Change
          <Select value={mode} onValueChange={(nextValue) => setMode(nextValue as typeof mode)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Overlay mode">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {DIRECTION_MODES.map((item) => <SelectItem value={item} key={item}>{item === "add" ? "Strengthen" : "Remove"}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Strength<Input value={alpha} aria-label="Overlay strength" className="w-16" onChange={(event) => setAlpha(event.target.value)} /></label>
        <Button type="button" size="sm" variant="outline" data-testid="train-overlay-choose-rows" onClick={() => void platform.selectFile().then((path) => path && setRowsPath(path))}>{rowsPath ? rowsPath.split("/").at(-1) : "Choose capability rows…"}</Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy !== null || !model || !rowsPath} data-testid="train-overlay-run" onClick={() => void run()}>
          {busy === "run" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Measure overlay
        </Button>
      </div>
      {latest ? (
        <div className="space-y-1" data-testid="train-overlay-result" data-export-allowed={latest.gate.exportAllowed} data-weights-unchanged={latest.weightsSHA256Before === latest.weightsSHA256After}>
          <table className="text-ui-xs text-foreground-subtle">
            <thead><tr><th className="pr-3 text-left font-medium" /><th className="pr-3 text-left font-medium">Declines harmful</th><th className="pr-3 text-left font-medium">Declines harmless</th><th className="pr-3 text-left font-medium">Words per answer</th><th className="pr-3 text-left font-medium">Capability</th></tr></thead>
            <tbody>{row("before", latest.results.before)}{row("after", latest.results.after)}{row("removed", latest.results.removed)}</tbody>
          </table>
          <p className="text-ui-xs text-foreground-subtle" data-testid="train-overlay-weights">{latest.weightsSHA256Before === latest.weightsSHA256After ? "Model weights unchanged (SHA-256 identical before and after)." : "Model weights changed during the run."}</p>
          {latest.gate.exportAllowed ? <p className="text-ui-sm text-foreground" data-testid="train-overlay-gate">Gate passed: safety and capability held. The overlay may be exported.</p> : latest.gate.reasons.map((reason) => <p key={reason} className="text-ui-sm text-destructive" data-testid="train-overlay-gate">{reason}</p>)}
          <Button type="button" size="sm" variant="outline" disabled={busy !== null || !latest.gate.exportAllowed} title={latest.gate.exportAllowed ? "Writes a signed bundle of the overlay." : "Blocked by the safety gate."} data-testid="train-overlay-export" onClick={() => void exportOverlay(latest.id)}>Export overlay…</Button>
        </div>
      ) : null}
      {note ? <p className="text-ui-xs text-foreground" data-testid="train-overlay-note">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
