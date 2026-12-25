/**
 * Train → Model Studio → Standard benchmarks (specs/model-studio-benchmark-row2818.md, row 2818): scores an adapter and
 * its parent model on HellaSwag, MMLU or GSM8K rows, saves the result beside the model card and shows it against the parent.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { BENCHMARK_IDS, BENCHMARK_LABEL, describeBenchmark, type BenchmarkId, type BenchmarkRecord } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function TrainStudioBenchmark({ adapterId, call, disabled }: { adapterId: string; call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const [benchmark, setBenchmark] = useState<BenchmarkId>("hellaswag");
  const [rowsPath, setRowsPath] = useState("");
  const [limit, setLimit] = useState("40");
  const [records, setRecords] = useState<readonly BenchmarkRecord[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listBenchmarks", adapterId }); setRecords(r.benchmarks ?? []); }, [call, adapterId]);
  useEffect(() => { void refresh().catch(() => setRecords([])); }, [refresh]);
  const work = async (label: string, fn: () => Promise<void>) => {
    setBusy(label); setError(null);
    try { await fn(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(null); }
  };
  const fetchSample = () => work("fetch", async () => {
    const r = await call({ op: "fetchBenchmarkSample", benchmark, rows: Math.min(100, Math.max(1, Number(limit) || 40)) });
    if (!r.ok || !r.benchmarkSample) throw new Error(r.error ?? "No sample was downloaded.");
    setRowsPath(r.benchmarkSample.path);
    setNote(`Downloaded ${r.benchmarkSample.rows} rows from ${r.benchmarkSample.source} to ${r.benchmarkSample.path}.`);
  });
  const run = () => work("run", async () => {
    const r = await call({ op: "runBenchmark", adapterId, benchmark, rowsPath, limit: Math.min(200, Math.max(1, Number(limit) || 40)) });
    if (!r.ok || !r.benchmark) throw new Error(r.error ?? "The benchmark did not run.");
    setRecords(r.benchmarks ?? []);
  });
  return (
    <div className="space-y-2" data-testid="train-benchmark">
      <div className="text-ui-sm font-medium text-foreground">Standard benchmarks</div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Benchmark
          <Select value={benchmark} onValueChange={(nextValue) => { setBenchmark(nextValue as BenchmarkId); setRowsPath(""); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Benchmark">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {BENCHMARK_IDS.map((id) => <SelectItem value={id} key={id}>{BENCHMARK_LABEL[id]}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Rows<Input value={limit} aria-label="Benchmark rows" className="w-16" onChange={(event) => setLimit(event.target.value)} /></label>
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-benchmark-fetch" title="Downloads the first rows of the benchmark's published split from Hugging Face (one request, only when you click)." onClick={() => void fetchSample()}>
          {busy === "fetch" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Download sample
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-benchmark-choose" onClick={() => void platform.selectFile().then((path) => path && setRowsPath(path))}>{rowsPath ? rowsPath.split("/").at(-1) : "Choose rows file…"}</Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy !== null || !rowsPath} data-testid="train-benchmark-run" onClick={() => void run()}>
          {busy === "run" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Score model and parent
        </Button>
      </div>
      {note ? <p className="text-ui-xs text-foreground-subtle" data-testid="train-benchmark-note">{note}</p> : null}
      <ul className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-benchmark-results">
        {records.map((record) => <li key={record.id} data-testid="train-benchmark-record" data-benchmark={record.benchmark}>{describeBenchmark(record)}</li>)}
      </ul>
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
