// IMPROVE mode (ledger row 3016): a Python kernel against the loaded local model, a hard
// forward-pass budget shown as a counter, and one application of the kernel's proposed edit with a
// signed receipt. There is no training loop and no gradient anywhere in this path.
import { useState } from "react";
import type { WeightApplyResult, WeightFileView, WeightKernelResult } from "@orvlet/shared/weight-space";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { WeightSpaceOutcome } from "./WeightSpaceOutcome.js";
import type { WeightSpaceCall } from "./weightSpaceUi.js";
import { DEFAULT_KERNEL } from "./weightSpaceUi.js";

export function WeightSpaceImprove({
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
  const [budget, setBudget] = useState("4");
  const [code, setCode] = useState(DEFAULT_KERNEL);
  const [result, setResult] = useState<WeightKernelResult | null>(null);
  const [applied, setApplied] = useState<WeightApplyResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const maximum = Math.max(1, Math.min(100, Number(budget) || 1));
  const used = result?.forwardPasses ?? 0;
  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (failureValue) {
      setError(failureValue instanceof Error ? failureValue.message : String(failureValue));
    } finally {
      setBusy(null);
    }
  };
  const runKernel = () => void run("run", async () => {
    setApplied(null);
    const response = await call({ op: "kernel", path, code, maxForwardPasses: maximum });
    if (!response.kernel) throw new Error(response.error ?? "The kernel did not run.");
    setResult(response.kernel);
    if (!response.kernel.ok && response.kernel.error) setError(response.kernel.error);
  });
  const apply = () => void run("apply", async () => {
    if (!result || result.edits.length === 0) return;
    if (isRemoteWorkspace) throw new Error("Remote workspaces cannot write local Weight Space artifacts or receipts.");
    if (!workspacePath) throw new Error("Open this folder as a project to write receipts.");
    const response = await call({
      op: "apply",
      path,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      mode: "improve",
      edits: result.edits,
      budget: { maxForwardPasses: result.maxForwardPasses, usedForwardPasses: result.forwardPasses },
      note: (result.output.trim().split("\n").at(-1) ?? "").slice(0, 500),
      kernel: { interpreter: result.interpreter, forwardPasses: result.forwardPasses, output: result.output.slice(0, 20_000) },
    });
    if (!response.applied) throw new Error(response.error ?? "The edit was not applied.");
    setApplied(response.applied);
  });
  return (
    <div className="space-y-3" data-testid="weight-space-improve">
      <div className="flex flex-wrap items-end gap-3 rounded-lg border border-border p-2">
        <div className="min-w-0">
          <div className="text-ui-sm font-medium text-foreground">Forward-pass budget</div>
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">Every ws.forward(...) call spends one pass. A kernel that asks for more is stopped; no training loop can run.</p>
        </div>
        <label className="text-ui-xs text-foreground-subtle">Maximum<Input aria-label="Maximum forward passes" data-testid="weight-space-budget" className="h-8 w-20" inputMode="numeric" value={budget} onChange={(event) => setBudget(event.target.value)} /></label>
        <div className="rounded-md bg-surface px-3 py-1.5 text-ui-sm font-medium text-foreground" data-testid="weight-space-forward-count" aria-live="polite">
          {used} / {result?.maxForwardPasses ?? maximum} forward passes
        </div>
        <span className="text-ui-xs text-foreground-subtle" data-testid="weight-space-improve-model">{inspection.model.architecture ?? "weights only"}{inspection.forwardable ? " · real Llama forward available" : " · no forward pass for this file"}</span>
      </div>
      <label htmlFor="weight-space-kernel" className="block text-ui-sm font-medium text-foreground">Python kernel</label>
      <p className="text-ui-xs text-foreground-subtle">Loaded in <code className="font-mono">ws</code>: <code className="font-mono">ws.encode</code>, <code className="font-mono">ws.forward</code>, <code className="font-mono">ws.top</code>, <code className="font-mono">ws.tensor</code>, <code className="font-mono">ws.scale_columns</code>, <code className="font-mono">ws.zero_columns</code>. Runs with the local Python 3 and numpy; nothing leaves this Mac.</p>
      <Textarea id="weight-space-kernel" data-testid="weight-space-kernel" className="min-h-56 resize-y font-mono text-ui-xs" spellCheck={false} value={code} onChange={(event) => setCode(event.target.value)} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="weight-space-run-kernel" onClick={runKernel}>{busy === "run" ? "Running…" : "Run kernel"}</Button>
        <Button type="button" size="sm" disabled={!result || result.edits.length === 0 || isRemoteWorkspace || !workspacePath || busy !== null} data-testid="weight-space-apply-kernel" onClick={apply}>Apply {result?.edits.length ?? 0} edit{result?.edits.length === 1 ? "" : "s"} and write receipt</Button>
        {isRemoteWorkspace ? <span className="text-ui-xs text-foreground-subtle">Remote workspace active: Apply is disabled.</span> : null}
        {busy === "apply" ? <span role="status" className="text-ui-xs text-foreground-subtle">Applying the kernel's edit and signing…</span> : null}
      </div>
      {result ? (
        <div className="space-y-1 rounded-lg border border-border bg-surface/40 p-2 text-ui-xs" data-testid="weight-space-kernel-result">
          <div className="flex flex-wrap gap-3 text-foreground-subtle">
            <span className={result.ok ? "text-foreground" : "text-destructive"}>{result.ok ? "Kernel finished" : "Kernel stopped"}</span>
            <span>{result.forwardPasses} / {result.maxForwardPasses} passes</span>
            <span>{(result.durationMs / 1000).toFixed(1)} s</span>
            <span className="break-all font-mono">{result.interpreter}</span>
          </div>
          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-ui-xs text-foreground" data-testid="weight-space-kernel-output">{result.output || "(no printed output)"}</pre>
          {result.edits.length > 0 ? <div className="font-mono text-foreground-subtle" data-testid="weight-space-kernel-edits">{result.edits.map((edit) => `${edit.op} ${edit.axis} ${edit.from}–${edit.to} · ${edit.tensor}${edit.op === "scale" ? ` ×${edit.factor}` : ""}`).join("\n")}</div> : null}
        </div>
      ) : null}
      {applied ? <WeightSpaceOutcome applied={applied} call={call} /> : null}
      {error ? <p role="alert" className="whitespace-pre-wrap text-ui-xs text-destructive" data-testid="weight-space-improve-error">{error}</p> : null}
    </div>
  );
}
