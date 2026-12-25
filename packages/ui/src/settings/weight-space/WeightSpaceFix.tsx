// FIX mode (ledger row 3016): describe a failure, propose tensor/column edits, preview the exact
// changed fraction, then apply one shot and compare the base file with the edited copy.
import { useMemo, useState } from "react";
import {
  formatChangedFraction,
  normalizeWeightEdit,
  type WeightApplyResult,
  type WeightEdit,
  type WeightEditPreview,
  type WeightFileView,
  type WeightPolicyEvaluationView,
} from "@orvlet/shared/weight-space";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { WeightSpaceOutcome } from "./WeightSpaceOutcome.js";
import type { WeightSpaceCall } from "./weightSpaceUi.js";
import { editableTensors, formatCount, toWeightEdit } from "./weightSpaceUi.js";

export function parseAgentPlan(text: string, knownTensors: readonly string[]): { ok: true; explanation: string; edits: WeightEdit[] } | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "The plan is not valid JSON." };
  }
  const plan = value as { explanation?: unknown; edits?: unknown };
  if (!plan || typeof plan.explanation !== "string" || !plan.explanation.trim()) return { ok: false, error: "The plan needs an explanation of the failure." };
  if (!Array.isArray(plan.edits) || plan.edits.length === 0 || plan.edits.length > 64) return { ok: false, error: "The plan needs between 1 and 64 edits." };
  const edits: WeightEdit[] = [];
  for (const raw of plan.edits as Array<Record<string, unknown>>) {
    const tensor = typeof raw?.tensor === "string" ? raw.tensor : "";
    if (!knownTensors.includes(tensor)) return { ok: false, error: `The plan names a tensor this file does not have: ${tensor || "(none)"}.` };
    const op = raw.op === "scale" ? "scale" : raw.op === "zero" ? "zero" : null;
    const axis = raw.axis === "rows" ? "rows" : "columns";
    if (!op || !Number.isInteger(raw.from) || !Number.isInteger(raw.to)) return { ok: false, error: `The edit of ${tensor} needs op "zero" or "scale" and whole-number from/to.` };
    const factor = typeof raw.factor === "number" ? raw.factor : op === "zero" ? 0 : 1;
    edits.push({ tensor, op, axis, from: raw.from as number, to: raw.to as number, factor });
  }
  return { ok: true, explanation: plan.explanation.trim().slice(0, 4000), edits };
}

function describeEdit(edit: WeightEdit): string {
  const action = edit.op === "zero" ? "zero" : `scale ×${edit.factor}`;
  return `${action} ${edit.axis} ${edit.from}–${edit.to} of ${edit.tensor}`;
}

export function WeightSpaceFix({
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
  const tensors = useMemo(() => editableTensors(inspection), [inspection]);
  const [failure, setFailure] = useState("");
  const [tensor, setTensor] = useState(tensors.find((row) => row.shape.length >= 2)?.name ?? tensors[0]?.name ?? "");
  const [op, setOp] = useState<"scale" | "zero">("zero");
  const [axis, setAxis] = useState<"columns" | "rows">("columns");
  const [from, setFrom] = useState("0");
  const [to, setTo] = useState("64");
  const [factor, setFactor] = useState("0.5");
  const [edits, setEdits] = useState<WeightEdit[]>([]);
  const [preview, setPreview] = useState<WeightEditPreview | null>(null);
  const [applied, setApplied] = useState<WeightApplyResult | null>(null);
  const [scenePath, setScenePath] = useState("");
  const [baseEvaluation, setBaseEvaluation] = useState<WeightPolicyEvaluationView | null>(null);
  const [planText, setPlanText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selected = tensors.find((row) => row.name === tensor);
  const draft: WeightEdit = { tensor, op, axis, from: Number(from), to: Number(to), factor: Number(factor) };
  const normalized = useMemo(() => {
    if (!selected || !Number.isInteger(draft.from) || !Number.isInteger(draft.to)) return null;
    try {
      return normalizeWeightEdit(draft, selected);
    } catch {
      return null;
    }
  }, [draft, selected]);
  const add = () => {
    if (!normalized) return;
    setEdits((current) => [...current, normalized]);
    setPreview(null);
    setApplied(null);
  };
  const run = (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try {
      return work().catch((failureValue: unknown) => setError(failureValue instanceof Error ? failureValue.message : String(failureValue))).finally(() => setBusy(null));
    } catch (failureValue) {
      setError(failureValue instanceof Error ? failureValue.message : String(failureValue));
      setBusy(null);
      return Promise.resolve();
    }
  };
  const previewNow = () => void run("preview", async () => {
    const result = await call({ op: "preview", path, edits: edits.map(toWeightEdit) });
    if (!result.preview) throw new Error(result.error ?? "The preview failed.");
    setPreview(result.preview);
  });
  const evaluateNow = () => void run("evaluate", async () => {
    const result = await call({ op: "evaluate", path, scenePath: scenePath.trim() });
    if (!result.evaluation) throw new Error(result.error ?? "The evaluation failed.");
    setBaseEvaluation(result.evaluation);
  });
  const importPlan = () => {
    setError(null);
    const parsed = parseAgentPlan(planText, tensors.map((row) => row.name));
    if (!parsed.ok) { setError(parsed.error); return; }
    setFailure(parsed.explanation);
    setEdits(parsed.edits);
    setPreview(null);
    setApplied(null);
  };
  const applyNow = () => void run("apply", async () => {
    if (isRemoteWorkspace) throw new Error("Remote workspaces cannot write local Weight Space artifacts or receipts.");
    if (!workspacePath) throw new Error("Open this folder as a project to write receipts.");
    if (!failure.trim()) throw new Error("Describe the failure this edit repairs.");
    const result = await call({
      op: "apply",
      path,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      mode: "fix",
      edits: edits.map(toWeightEdit),
      failure: failure.trim(),
      ...(scenePath.trim() ? { scenePath: scenePath.trim() } : {}),
    });
    if (!result.applied) throw new Error(result.error ?? "The edit was not applied.");
    setApplied(result.applied);
  });
  return (
    <div className="space-y-3" data-testid="weight-space-fix">
      <div className="space-y-2 rounded-lg border border-border p-2">
        <div className="text-ui-sm font-medium text-foreground">Episode set (optional)</div>
        <p className="text-ui-xs text-foreground-subtle">A scene.json for a small policy. The base and the edited copy are both run over its episodes and the receipt records both results.</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label="Scene file" data-testid="weight-space-scene-path" className="h-8 min-w-0 flex-1" placeholder="/path/to/scene.json" value={scenePath} onChange={(event) => { setScenePath(event.target.value); setBaseEvaluation(null); }} />
          <Button type="button" size="sm" variant="outline" disabled={!scenePath.trim() || busy !== null} data-testid="weight-space-evaluate-base" onClick={evaluateNow}>Evaluate base</Button>
        </div>
        {baseEvaluation ? (
          <div className="space-y-1 text-ui-xs" data-testid="weight-space-base-evaluation">
            <div className="text-foreground">{formatCount(baseEvaluation.successes)} of {formatCount(baseEvaluation.episodes)} episodes succeed with the base weights.</div>
            {baseEvaluation.firstFailure ? <div className="font-mono text-foreground-subtle" data-testid="weight-space-first-failure" data-episode={JSON.stringify(baseEvaluation.firstFailure)}>First failure from x={baseEvaluation.firstFailure.start.toFixed(4)}: {baseEvaluation.firstFailure.outcome} after {baseEvaluation.firstFailure.steps} steps ({baseEvaluation.firstFailure.actions.slice(0, 8).join(", ")}…)</div> : null}
          </div>
        ) : null}
      </div>

      <div className="space-y-2 rounded-lg border border-border p-2">
        <div className="text-ui-sm font-medium text-foreground">Agent plan (optional)</div>
        <p className="text-ui-xs text-foreground-subtle">Paste the agent's one-shot answer as JSON with an explanation and edits. It fills the failure and the proposed edits below; nothing is applied until you click Apply.</p>
        <Textarea aria-label="Agent plan" data-testid="weight-space-plan-text" className="min-h-16 font-mono" placeholder='{"explanation": "...", "edits": [{"tensor": "b3", "op": "zero", "axis": "columns", "from": 0, "to": 1, "factor": 0}]}' value={planText} onChange={(event) => setPlanText(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={!planText.trim()} data-testid="weight-space-import-plan" onClick={importPlan}>Import agent plan</Button>
      </div>

      <div className="rounded-lg border border-border p-2">
        <label htmlFor="weight-space-failure" className="text-ui-sm font-medium text-foreground">The failure</label>
        <p className="text-ui-xs text-foreground-subtle">Describe what the policy or model does wrong. It is recorded in the receipt beside the edit.</p>
        <Textarea id="weight-space-failure" data-testid="weight-space-fix-failure" className="mt-1 min-h-16" placeholder="A trained policy never gets the car over the strip; it drives straight at the ramp and stalls." value={failure} onChange={(event) => setFailure(event.target.value)} />
      </div>

      <div className="space-y-2 rounded-lg border border-border p-2">
        <div className="text-ui-sm font-medium text-foreground">Proposed tensor edit</div>
        <div className="grid gap-2 sm:grid-cols-2">
          <Select value={tensor} onValueChange={(value) => { setTensor(value); setAxis("columns"); }}>
            <SelectTrigger aria-label="Tensor" data-testid="weight-space-edit-tensor"><SelectValue /></SelectTrigger>
            <SelectContent className="max-h-80">{tensors.map((row) => <SelectItem key={row.name} value={row.name}>{row.name} · {row.shape.join("×")}</SelectItem>)}</SelectContent>
          </Select>
          <div className="grid grid-cols-2 gap-2">
            <Select value={op} onValueChange={(value) => setOp(value as "scale" | "zero")}>
              <SelectTrigger aria-label="Operation" data-testid="weight-space-edit-op"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="zero">Zero</SelectItem><SelectItem value="scale">Scale</SelectItem></SelectContent>
            </Select>
            <Select value={axis} onValueChange={(value) => setAxis(value as "columns" | "rows")} disabled={selected ? selected.shape.length < 2 : true}>
              <SelectTrigger aria-label="Axis" data-testid="weight-space-edit-axis"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="columns">Columns</SelectItem><SelectItem value="rows">Rows</SelectItem></SelectContent>
            </Select>
          </div>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-ui-xs text-foreground-subtle">From<Input aria-label="From" data-testid="weight-space-edit-from" className="h-8 w-20" inputMode="numeric" value={from} onChange={(event) => setFrom(event.target.value)} /></label>
          <label className="text-ui-xs text-foreground-subtle">To<Input aria-label="To" data-testid="weight-space-edit-to" className="h-8 w-20" inputMode="numeric" value={to} onChange={(event) => setTo(event.target.value)} /></label>
          {op === "scale" ? <label className="text-ui-xs text-foreground-subtle">Factor<Input aria-label="Factor" data-testid="weight-space-edit-factor" className="h-8 w-24" inputMode="decimal" value={factor} onChange={(event) => setFactor(event.target.value)} /></label> : null}
          <Button type="button" size="sm" variant="outline" disabled={!normalized} data-testid="weight-space-add-edit" onClick={add}>Add edit</Button>
          <span className="text-ui-xs text-foreground-subtle" data-testid="weight-space-draft-count">{normalized ? `${formatCount(normalized.changed)} parameters would change` : "Choose a range inside the tensor."}</span>
        </div>
        <ol className="space-y-1" data-testid="weight-space-proposed-edits">
          {edits.length === 0 ? <li className="text-ui-xs text-foreground-subtle">No edit proposed yet.</li> : edits.map((edit, index) => (
            <li key={`${edit.tensor}-${index}`} className="flex flex-wrap items-center gap-2 text-ui-xs">
              <span className="min-w-0 flex-1 break-words font-mono text-foreground">{describeEdit(edit)}</span>
              <Button type="button" size="sm" variant="ghost" data-testid={`weight-space-remove-edit-${index}`} onClick={() => { setEdits((current) => current.filter((_, at) => at !== index)); setPreview(null); setApplied(null); }}>Remove</Button>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={edits.length === 0 || busy !== null} data-testid="weight-space-preview" onClick={previewNow}>Preview</Button>
          <Button type="button" size="sm" disabled={edits.length === 0 || !failure.trim() || isRemoteWorkspace || !workspacePath || busy !== null} data-testid="weight-space-apply" onClick={applyNow}>Apply and write receipt</Button>
          {isRemoteWorkspace ? <span className="text-ui-xs text-foreground-subtle">Remote workspace active: Apply is disabled.</span> : null}
          {busy ? <span role="status" className="text-ui-xs text-foreground-subtle">{busy === "preview" ? "Counting the change…" : "Writing the edited copy and signing the receipt…"}</span> : null}
        </div>
      </div>

      {preview ? (
        <div className="space-y-1 rounded-lg border border-border p-2 text-ui-xs" data-testid="weight-space-preview-result">
          <div className="text-ui-sm text-foreground">{formatChangedFraction(preview.changedFraction)} · {formatCount(preview.changedParameters)} of {formatCount(preview.totalParameters)} parameters</div>
          <div className="text-foreground-subtle">{preview.tensors.map((row) => `${row.name}: ${formatCount(row.changed)}`) }</div>
          <table className="w-full text-left font-mono text-ui-xs">
            <thead className="text-foreground-subtlest"><tr><th className="py-1 pr-2 font-medium">Tensor</th><th className="py-1 pr-2 font-medium">Row</th><th className="py-1 pr-2 font-medium">Column</th><th className="py-1 pr-2 font-medium">Before</th><th className="py-1 font-medium">After</th></tr></thead>
            <tbody>{preview.samples.map((sample, index) => <tr key={`${sample.tensor}-${index}`}><td className="py-0.5 pr-2">{sample.tensor}</td><td className="py-0.5 pr-2">{sample.row}</td><td className="py-0.5 pr-2">{sample.column}</td><td className="py-0.5 pr-2">{sample.before.toFixed(6)}</td><td className="py-0.5">{sample.after.toFixed(6)}</td></tr>)}</tbody>
          </table>
        </div>
      ) : null}
      {applied ? <WeightSpaceOutcome applied={applied} call={call} /> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="weight-space-fix-error">{error}</p> : null}
    </div>
  );
}
