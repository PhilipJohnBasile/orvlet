/**
 * Train → Model Studio → One-click Optimize (specs/one-click-optimize-v830.md): builds quantized variants of an unquantized
 * MLX chat model, scores each and the original on the same benchmark rows, times decoding on this Mac and keeps the
 * fastest variant that matches the original's score.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { BENCHMARK_IDS, BENCHMARK_LABEL, DEFAULT_OPTIMIZE_VARIANTS, OPTIMIZE_VARIANTS, type BenchmarkId, type OptimizeRecord, type OptimizeVariantId, type OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function TrainStudioOptimize({ models, call, disabled }: { models: readonly OrvletEngineModel[]; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const candidates = models.filter((model) => model.format === "mlx" && model.kind === "chat");
  const [model, setModel] = useState("");
  const [name, setName] = useState("optimized");
  const [benchmark, setBenchmark] = useState<BenchmarkId>("hellaswag");
  const [rowsPath, setRowsPath] = useState("");
  const [limit, setLimit] = useState("40");
  const [chosen, setChosen] = useState<readonly OptimizeVariantId[]>(DEFAULT_OPTIMIZE_VARIANTS);
  const [runs, setRuns] = useState<readonly OptimizeRecord[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => setRuns((await call({ op: "listOptimizeRuns" })).optimizeRuns ?? []), [call]);
  useEffect(() => { void refresh().catch(() => setRuns([])); }, [refresh]);
  const work = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(null);
    try { await fn(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(null); }
  };
  const fetchSample = () => work("fetch", async () => {
    const r = await call({ op: "fetchBenchmarkSample", benchmark, rows: Math.min(100, Math.max(1, Number(limit) || 40)) });
    if (!r.ok || !r.benchmarkSample) throw new Error(r.error ?? "No sample was downloaded.");
    setRowsPath(r.benchmarkSample.path);
  });
  const run = () => work("run", async () => {
    const r = await call({ op: "runOptimize", model: model || candidates[0]!.id, name: name.trim(), benchmark, rowsPath, limit: Math.min(200, Math.max(1, Number(limit) || 40)), variants: [...chosen], margin: 0, keepRejected: false });
    if (!r.ok || !r.optimize) throw new Error(r.error ?? "Optimize did not finish.");
    setRuns(r.optimizeRuns ?? []);
  });
  const toggle = (id: OptimizeVariantId) => setChosen((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  const latest = runs[0];
  return (
    <div className="space-y-2" data-testid="train-optimize">
      <div className="text-ui-sm font-medium text-foreground">Optimize for speed</div>
      <p className="text-ui-xs text-foreground-subtle">Builds quantized versions, scores each and the original on the same rows, times decoding on this Mac, and keeps the fastest one that scores at least as well as the original.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Model
          <Select value={toSelectValue(model || candidates[0]?.id || "")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setModel(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Model to optimize">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {candidates.length === 0 ? <SelectItem value={SELECT_EMPTY_VALUE}>No MLX chat model yet</SelectItem> : null}
            {candidates.map((item) => <SelectItem value={item.id} key={item.id}>{item.name}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Name prefix<Input value={name} aria-label="Optimized model name prefix" className="w-36" onChange={(event) => setName(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Quality check
          <Select value={benchmark} onValueChange={(nextValue) => { setBenchmark(nextValue as BenchmarkId); setRowsPath(""); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Quality check">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {BENCHMARK_IDS.map((id) => <SelectItem value={id} key={id}>{BENCHMARK_LABEL[id]}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Rows<Input value={limit} aria-label="Optimize rows" className="w-16" onChange={(event) => setLimit(event.target.value)} /></label>
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-optimize-fetch" title="Downloads the first rows of the benchmark's published split from Hugging Face (one request, only when you click)." onClick={() => void fetchSample()}>
          {busy === "fetch" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Download sample
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-optimize-choose" onClick={() => void platform.selectFile().then((path) => path && setRowsPath(path))}>{rowsPath ? rowsPath.split("/").at(-1) : "Choose rows file…"}</Button>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-ui-xs text-foreground-subtle" data-testid="train-optimize-variants">
        {(Object.keys(OPTIMIZE_VARIANTS) as OptimizeVariantId[]).map((id) => (
          <label key={id} className="flex items-center gap-1"><input type="checkbox" checked={chosen.includes(id)} onChange={() => toggle(id)} aria-label={`Try ${OPTIMIZE_VARIANTS[id].label}`} />{OPTIMIZE_VARIANTS[id].label}</label>
        ))}
      </div>
      <Button type="button" size="sm" disabled={disabled || busy !== null || !rowsPath || candidates.length === 0 || chosen.length === 0 || !name.trim()} data-testid="train-optimize-run" onClick={() => void run()}>
        {busy === "run" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Optimize
      </Button>
      {busy === "run" ? <p className="text-ui-xs text-foreground-subtle">Building and measuring each version. This can take a long while on a large model.</p> : null}
      {latest ? (
        <div className="space-y-1" data-testid="train-optimize-result" data-winner={latest.winner}>
          <p className="text-ui-sm text-foreground" data-testid="train-optimize-summary">{latest.summary}</p>
          <ul className="space-y-0.5 text-ui-xs text-foreground-subtle">
            {latest.measures.map((item) => (
              <li key={item.variant} data-testid="train-optimize-row" data-variant={item.variant} data-verdict={item.verdict}>
                {item.label}: {item.correct !== undefined ? `${item.correct} of ${item.total} correct, ${item.tokensPerSecond?.toFixed(1)} tok/s decode${item.prefillTokensPerSecond !== undefined ? `, ${item.prefillTokensPerSecond.toFixed(1)} tok/s prefill` : ""}` : "not measured"} — {item.reason}
              </li>
            ))}
          </ul>
          {latest.notRun.map((note) => <p key={note} className="text-ui-xs text-foreground-subtle">Not run: {note}</p>)}
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
