/**
 * Train → Model Studio → Soup (specs/model-studio-soup-row2824.md, row 2824): average adapters of one base at chosen
 * weights, preview the held-out loss at each mixing point, and save the chosen point as a new adapter.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import { interpolationPoints, type SoupSweepResult, type TrainingAdapterView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";

const W = 280;
const H = 90;

export function soupPlotPoints(result: SoupSweepResult): { x: number; y: number; index: number }[] {
  const measured = result.points.map((point, index) => ({ point, index })).filter((item) => item.point.heldOutLoss !== undefined);
  if (measured.length < 2) return [];
  const losses = measured.map((item) => item.point.heldOutLoss!);
  const min = Math.min(...losses);
  const span = Math.max(...losses) - min || 1;
  return measured.map((item, position) => ({ index: item.index, x: (position / (measured.length - 1)) * W, y: H - ((item.point.heldOutLoss! - min) / span) * H }));
}

export function TrainStudioSoup({ adapters, call, disabled }: { adapters: readonly TrainingAdapterView[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const [chosen, setChosen] = useState<string[]>([]);
  const [setPath, setSetPath] = useState("");
  const [version, setVersion] = useState("held-out-v1");
  const [count, setCount] = useState("5");
  const [result, setResult] = useState<SoupSweepResult | undefined>();
  const [pick, setPick] = useState<number | undefined>();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const bases = new Set(adapters.filter((view) => chosen.includes(view.record.id)).map((view) => view.record.baseModel));
  const ready = chosen.length >= 2 && bases.size === 1 && Boolean(setPath);
  const work = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try { await fn(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(null); }
  };
  const points = () => {
    if (chosen.length === 2) return interpolationPoints(Number(count) || 5);
    const equal = chosen.map(() => Math.round((1 / chosen.length) * 1000) / 1000);
    return [...chosen.map((_, index) => chosen.map((__, other) => (other === index ? 1 : 0))), equal];
  };
  const sweep = () => work("sweep", async () => {
    setResult(undefined);
    setPick(undefined);
    const response = await call({ op: "soupSweep", adapterIds: chosen, points: points(), evaluationSetPath: setPath, evaluationSetVersion: version.trim() || "held-out" });
    if (!response.ok || !response.soupSweep) throw new Error(response.error ?? "The sweep did not run.");
    setResult(response.soupSweep);
    setPick(response.soupSweep.best);
  });
  const save = () => work("save", async () => {
    if (!result || pick === undefined) return;
    const response = await call({ op: "saveSoup", adapterIds: [...chosen], weights: [...result.points[pick]!.weights], name: name.trim() });
    if (!response.ok) throw new Error(response.error ?? "The adapter was not saved.");
    setNote(`Saved adapter ${response.soupAdapterId} at weights ${result.points[pick]!.weights.join(", ")}.`);
  });
  const plot = result ? soupPlotPoints(result) : [];

  if (adapters.length < 2) return null;
  return (
    <div className="space-y-2" data-testid="train-soup">
      <div className="text-ui-sm font-medium text-foreground">Adapter soup</div>
      <div className="flex flex-wrap gap-3">
        {adapters.map((view) => (
          <label key={view.record.id} className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
            <Checkbox checked={chosen.includes(view.record.id)} aria-label={`Average ${view.record.name}`} onCheckedChange={(on) => setChosen((current) => (on === true ? [...current, view.record.id].slice(0, 4) : current.filter((id) => id !== view.record.id)))} />
            {view.record.name}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Button type="button" size="sm" variant="outline" data-testid="train-soup-choose-set" onClick={() => void platform.selectFile().then((path) => path && setSetPath(path))}>{setPath ? setPath.split("/").at(-1) : "Choose held-out set…"}</Button>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Set label<Input value={version} aria-label="Held-out set label" className="w-36" onChange={(event) => setVersion(event.target.value)} /></label>
        {chosen.length === 2 ? <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Points<Input value={count} aria-label="Soup points" className="w-16" onChange={(event) => setCount(event.target.value)} /></label> : null}
        <Button type="button" size="sm" variant="outline" disabled={disabled || !ready || busy !== null} data-testid="train-soup-sweep" onClick={() => void sweep()}>
          {busy === "sweep" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Preview sweep
        </Button>
      </div>
      {chosen.length >= 2 && bases.size > 1 ? <p className="text-ui-xs text-destructive">These adapters use different base models; choose adapters of one base.</p> : null}
      {result ? (
        <div className="space-y-1" data-testid="train-soup-result" data-best={result.best ?? ""}>
          {plot.length >= 2 ? (
            <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Held-out loss against mixing weight" className="rounded border border-border" data-testid="train-soup-plot">
              <polyline points={plot.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ")} fill="none" stroke="currentColor" strokeWidth={1.5} className="text-foreground" />
              {plot.map((point) => <circle key={point.index} cx={point.x} cy={point.y} r={pick === point.index ? 4 : 2.5} className={pick === point.index ? "fill-primary" : "fill-foreground"} />)}
            </svg>
          ) : null}
          <table className="text-ui-xs text-foreground-subtle">
            <thead><tr><th className="pr-3 text-left font-medium">Weights</th><th className="pr-3 text-left font-medium">Held-out loss</th><th /></tr></thead>
            <tbody>
              {result.points.map((point, index) => (
                <tr key={index} data-testid="train-soup-point" data-best={index === result.best}>
                  <td className="pr-3">{point.weights.join(" / ")}</td>
                  <td className="pr-3">{point.heldOutLoss !== undefined ? point.heldOutLoss.toFixed(4) : point.error ?? "–"}{index === result.best ? " (best)" : ""}</td>
                  <td><Button type="button" size="sm" variant="ghost" disabled={point.heldOutLoss === undefined} onClick={() => setPick(index)}>{pick === index ? "Chosen" : "Choose"}</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">New adapter name<Input value={name} aria-label="Soup adapter name" className="w-48" onChange={(event) => setName(event.target.value)} /></label>
            <Button type="button" size="sm" disabled={pick === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(name.trim()) || busy !== null} data-testid="train-soup-save" onClick={() => void save()}>Save chosen point</Button>
          </div>
        </div>
      ) : null}
      {note ? <p className="text-ui-xs text-foreground" data-testid="train-soup-note">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
