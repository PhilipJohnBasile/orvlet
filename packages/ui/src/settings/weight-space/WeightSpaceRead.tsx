// READ mode (ledger row 3016): the tensor rows and sampled statistics of a real local weight file,
// an inspector for one tensor, and a reasoning trace. Nothing is run and nothing is written until
// the person saves the trace.
import { useMemo, useState } from "react";
import type { WeightFileView } from "@orvlet/shared/weight-space";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { WeightSpaceCall } from "./weightSpaceUi.js";
import { formatCount, tensorTestId } from "./weightSpaceUi.js";

export function WeightSpaceRead({
  inspection,
  path,
  workspacePath,
  workspaceIdentity,
  isRemoteWorkspace = false,
  call,
}: {
  inspection: WeightFileView;
  path: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  isRemoteWorkspace?: boolean;
  call: WeightSpaceCall;
}) {
  const [selected, setSelected] = useState(inspection.tensors[0]?.name ?? "");
  const [trace, setTrace] = useState("");
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tensor = useMemo(() => inspection.tensors.find((row) => row.name === selected), [inspection, selected]);
  const save = async () => {
    if (isRemoteWorkspace || !workspacePath || !trace.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const result = await call({
        op: "trace",
        path,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        trace,
        mode: "read",
      });
      setSaved(result.tracePath ?? null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3" data-testid="weight-space-read">
      <div className="flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle">
        <span className="rounded-md bg-surface px-2 py-1 font-medium text-foreground">No forward pass runs in Read mode</span>
        <span data-testid="weight-space-read-summary">{formatCount(inspection.tensorCount)} {inspection.tensorCount === 1 ? "tensor" : "tensors"} · {formatCount(inspection.parameterCount)} {inspection.parameterCount === 1 ? "parameter" : "parameters"} · {inspection.format} · {inspection.model.architecture ?? "unknown architecture"}</span>
      </div>
      <div className="grid min-h-0 items-start gap-3 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <div className="min-w-0 self-start rounded-lg border border-border">
          <div className="max-h-[26rem] overflow-auto" role="listbox" aria-label="Tensors">
            <table className="w-full text-left text-ui-xs">
              <thead className="sticky top-0 bg-card text-foreground-subtlest">
                <tr>
                  <th className="px-2.5 py-1.5 font-medium">Tensor</th>
                  <th className="whitespace-nowrap px-2.5 py-1.5 font-medium">Shape</th>
                  <th className="whitespace-nowrap px-2.5 py-1.5 font-medium">Dtype</th>
                  <th className="whitespace-nowrap px-2.5 py-1.5 text-right font-medium">Sampled |w|</th>
                </tr>
              </thead>
              <tbody>
                {inspection.tensors.map((row, index) => (
                  <tr
                    key={row.name}
                    role="option"
                    aria-selected={row.name === selected}
                    tabIndex={0}
                    data-testid={tensorTestId(index)}
                    className={`cursor-pointer border-t border-border/60 font-mono hover:bg-surface-hover ${row.name === selected ? "bg-surface" : ""}`}
                    onClick={() => setSelected(row.name)}
                    onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") setSelected(row.name); }}
                  >
                    <td className="max-w-0 truncate px-2.5 py-1" title={row.name}>{row.name}</td>
                    <td className="whitespace-nowrap px-2.5 py-1 text-foreground-subtle">{row.shape.join("×")}</td>
                    <td className="whitespace-nowrap px-2.5 py-1 text-foreground-subtle">{row.dtype}</td>
                    <td className="whitespace-nowrap px-2.5 py-1 text-right tabular-nums text-foreground-subtle">{row.stats.absMean.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="min-w-0 space-y-2">
          {tensor ? (
            <div className="rounded-lg border border-border p-2.5" data-testid="weight-space-inspector">
              <div className="truncate font-mono text-ui-xs text-foreground" title={tensor.name}>{tensor.name}</div>
              <div className="mt-1 text-ui-xs text-foreground-subtle">
                {tensor.shape.join(" × ")} · {tensor.dtype} · {formatCount(tensor.elements)} parameters · sampled min {tensor.stats.min.toFixed(4)}, max {tensor.stats.max.toFixed(4)}, mean {tensor.stats.mean.toFixed(4)}
              </div>
              <table className="mt-2 w-full min-w-0 text-right font-mono text-ui-xs">
                <tbody>
                  {tensor.sampleRows.map((row) => (
                    <tr key={row.row}>
                      <td className="pr-2 text-left text-foreground-subtlest">[{row.row}]</td>
                      {row.values.map((value, column) => <td key={column} className="px-1 text-foreground-subtle">{value.toFixed(3)}</td>)}
                      <td className="pl-1 text-foreground-subtlest">…</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-1 text-ui-xs text-foreground-subtlest">Rows and columns are a window; statistics are sampled over at most 4,096 values.</p>
            </div>
          ) : null}
          <div className="rounded-lg border border-border p-2.5">
            <label htmlFor="weight-space-trace" className="text-ui-sm font-medium text-foreground">Reasoning trace</label>
            <p className="mb-1.5 text-ui-xs text-foreground-subtle">What do these weights appear to encode? Name the evidence you read, as in the article's “which game was this network trained on?”.</p>
            <Textarea
              id="weight-space-trace"
              data-testid="weight-space-trace"
              className="min-h-24 text-ui-sm"
              placeholder="For example: layer 0's input columns concentrate on the bottom rows, which looks like a paddle; layer 11's output separates the four actions."
              value={trace}
              onChange={(event) => { setTrace(event.target.value); setSaved(null); }}
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy || isRemoteWorkspace || !workspacePath || !trace.trim()} data-testid="weight-space-save-trace" onClick={() => void save()}>Save trace</Button>
              {isRemoteWorkspace ? (
                <span className="text-ui-xs text-foreground-subtle">Remote workspace active: local trace saves are disabled.</span>
              ) : !workspacePath ? (
                <span className="text-ui-xs text-foreground-subtle">Open a project to save receipts.</span>
              ) : null}
              {saved ? <span className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid="weight-space-trace-path">{saved}</span> : null}
            </div>
            {error ? <p role="alert" className="mt-2 text-ui-xs text-destructive">{error}</p> : null}
          </div>
        </div>
      </div>
    </div>
  );
}
