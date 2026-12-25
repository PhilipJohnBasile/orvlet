/**
 * Train → New fine-tune → Sweep (specs/model-studio-sweep-row2810.md, row 2810): a bounded grid over learning
 * rate, LoRA rank and batch size, run one job at a time and compared on the shared held-out split. Only the
 * winner's adapter is kept unless "Keep every adapter" is ticked.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import { expandSweepGrid, sweepGridProblem, type SweepGrid, type SweepRecord, type TrainingHyperparameters } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import type { TrainCall } from "./trainCall.js";

export function parseSweepAxis(text: string): number[] | undefined {
  const values = text.split(",").map((part) => part.trim()).filter(Boolean).map(Number);
  return values.length > 0 && values.every((value) => Number.isFinite(value)) ? values : undefined;
}

export function TrainStudioSweep({
  call,
  source,
  model,
  name,
  hyperparameters,
  disabled,
}: {
  call: TrainCall;
  source: { datasetPath: string } | { preparedDatasetId: string } | undefined;
  model: string;
  name: string;
  hyperparameters: TrainingHyperparameters | undefined;
  disabled: boolean;
}) {
  const [rates, setRates] = useState("");
  const [ranks, setRanks] = useState("");
  const [batches, setBatches] = useState("");
  const [keepAll, setKeepAll] = useState(false);
  const [sweeps, setSweeps] = useState<readonly SweepRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const result = await call({ op: "listSweeps" });
    if (result.sweeps) setSweeps(result.sweeps);
  }, [call]);
  useEffect(() => {
    void refresh().catch(() => undefined);
  }, [refresh]);
  const live = sweeps.some((sweep) => sweep.state === "running");
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => void refresh().catch(() => undefined), 2000);
    return () => clearInterval(timer);
  }, [live, refresh]);

  const grid: SweepGrid = {
    ...(parseSweepAxis(rates) ? { learningRate: parseSweepAxis(rates)! } : {}),
    ...(parseSweepAxis(ranks) ? { rank: parseSweepAxis(ranks)! } : {}),
    ...(parseSweepAxis(batches) ? { batchSize: parseSweepAxis(batches)! } : {}),
  };
  const problem = sweepGridProblem(grid);
  const cells = problem ? 0 : expandSweepGrid(grid).length;

  const start = async () => {
    if (!source || !hyperparameters || problem) return;
    setBusy(true);
    setError(null);
    try {
      const result = await call({ op: "startSweep", model, ...source, name: name.trim() || "sweep", hyperparameters, grid, keepAll });
      if (!result.ok) throw new Error(result.error ?? "The sweep did not start.");
      await refresh();
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2" data-testid="train-sweep">
      <div className="text-ui-sm font-medium text-foreground">Sweep</div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
          Learning rates (comma separated)
          <Input value={rates} aria-label="Sweep learning rates" className="w-44" placeholder="0.0001, 0.0002" onChange={(event) => setRates(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
          Ranks
          <Input value={ranks} aria-label="Sweep ranks" className="w-28" placeholder="4, 8" onChange={(event) => setRanks(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
          Batch sizes
          <Input value={batches} aria-label="Sweep batch sizes" className="w-28" placeholder="2, 4" onChange={(event) => setBatches(event.target.value)} />
        </label>
        <label className="flex items-center gap-2 pb-1 text-ui-xs text-foreground-subtle">
          <Checkbox checked={keepAll} aria-label="Keep every adapter" onCheckedChange={(value) => setKeepAll(value === true)} />
          Keep every adapter
        </label>
        <Button type="button" size="sm" variant="outline" disabled={disabled || busy || live || !source || !hyperparameters || Boolean(problem)} data-testid="train-sweep-start" onClick={() => void start()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
          Run sweep{cells ? ` (${cells} runs)` : ""}
        </Button>
      </div>
      {rates || ranks || batches ? <p className="text-ui-xs text-foreground-subtle">{problem ?? `${cells} runs, one at a time, ranked on the held-out split.`}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      {sweeps.slice(0, 3).map((sweep) => (
        <table key={sweep.id} className="text-ui-xs text-foreground-subtle" data-testid="train-sweep-table" data-state={sweep.state} data-winner={sweep.winner ?? ""}>
          <caption className="pb-1 text-left">
            {sweep.name} · {sweep.state}
            {sweep.winner ? ` · winner: run ${sweep.winner}` : ""}
          </caption>
          <thead>
            <tr>
              <th className="pr-3 text-left font-medium">Run</th>
              <th className="pr-3 text-left font-medium">Settings</th>
              <th className="pr-3 text-left font-medium">State</th>
              <th className="pr-3 text-left font-medium">Held-out loss</th>
              <th className="pr-3 text-left font-medium">Adapter</th>
            </tr>
          </thead>
          <tbody>
            {sweep.cells.map((cell) => (
              <tr key={cell.index} data-testid={`train-sweep-run-${cell.index}`} data-winner={cell.index === sweep.winner ? "true" : "false"}>
                <td className="pr-3">{cell.index}</td>
                <td className="pr-3">
                  {[cell.settings.learningRate !== undefined ? `lr ${cell.settings.learningRate}` : "", cell.settings.rank !== undefined ? `rank ${cell.settings.rank}` : "", cell.settings.batchSize !== undefined ? `batch ${cell.settings.batchSize}` : ""].filter(Boolean).join(", ")}
                </td>
                <td className="pr-3">{cell.state}</td>
                <td className="pr-3">{cell.heldOutLoss !== undefined ? cell.heldOutLoss.toFixed(4) : cell.error ? "failed" : "–"}</td>
                <td className="pr-3">{cell.adapterKept === undefined ? "–" : cell.adapterKept ? "kept" : "removed"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ))}
      {live ? (
        <Button type="button" size="sm" variant="ghost" data-testid="train-sweep-stop" onClick={() => void call({ op: "stopSweep", sweepId: sweeps.find((sweep) => sweep.state === "running")!.id }).then(refresh)}>
          Stop sweep
        </Button>
      ) : null}
    </div>
  );
}
