/**
 * Input forms for the three model-surgery kinds (specs/model-surgery-surface.md). Each form owns only its
 * fields; the card shell runs the preview and build requests and shows the results.
 */
import { useState } from "react";
import { FolderOpenIcon } from "lucide-react";
import { MODEL_MERGE_METHODS, MODEL_PRUNE_MODES, type ModelMergeMethod, type ModelSurgerySpec, type OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { MERGE_METHOD_LABELS, needsBase, parseLayerRanges, parseWeights, takesWeights } from "./trainSurgeryModel.js";

export interface SurgeryFormProps {
  readonly models: readonly OrvletEngineModel[];
  readonly busy: boolean;
  /** Run a preview (no name) or a build (named) of the spec; throws a readable message when the inputs are invalid. */
  readonly onRun: (mode: "preview" | "build", spec: () => ModelSurgerySpec, name: string) => void;
}

export function ModelSelect({ label, value, onChange, models, placeholder }: { label: string; value: string; onChange: (id: string) => void; models: readonly OrvletEngineModel[]; placeholder: string }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className="w-72">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {models.map((item) => (
          <SelectItem key={item.id} value={item.id}>
            {item.id}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function MergeForm({ models, busy, onRun }: SurgeryFormProps) {
  const [picked, setPicked] = useState<string[]>([]);
  const [method, setMethod] = useState<ModelMergeMethod>("linear");
  const [base, setBase] = useState("");
  const [weights, setWeights] = useState("");
  const [name, setName] = useState("");
  const toggle = (id: string) => setPicked((current) => (current.includes(id) ? current.filter((item) => item !== id) : current.length < 4 ? [...current, id] : current));
  const spec = (): ModelSurgerySpec => {
    const parsed = takesWeights(method) ? parseWeights(weights, picked.length) : undefined;
    return { kind: "merge", models: picked, method, ...(needsBase(method) ? { base } : {}), ...(parsed ? { weights: parsed } : {}) };
  };
  const ready = picked.length >= 2 && (!needsBase(method) || base !== "") && (method !== "slerp" || picked.length === 2);
  return (
    <div className="space-y-2" data-testid="surgery-merge">
      <fieldset className="space-y-1">
        <legend className="text-ui-xs text-foreground-subtle">Checkpoints to merge (choose 2 to 4)</legend>
        {models.map((item) => (
          <label key={item.id} className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={picked.includes(item.id)} onChange={() => toggle(item.id)} aria-label={`Merge ${item.id}`} />
            <span>{item.id}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={method} onValueChange={(value) => setMethod(value as ModelMergeMethod)}>
          <SelectTrigger aria-label="Merge method" className="w-56"><SelectValue /></SelectTrigger>
          <SelectContent>{MODEL_MERGE_METHODS.map((value) => <SelectItem key={value} value={value}>{MERGE_METHOD_LABELS[value]}</SelectItem>)}</SelectContent>
        </Select>
        {needsBase(method) ? <ModelSelect label="Base checkpoint" value={base} onChange={setBase} models={models} placeholder="Base checkpoint" /> : null}
        {takesWeights(method) ? <Input value={weights} aria-label="Merge weights" placeholder="Weights, e.g. 0.5, 0.5" className="w-48" onChange={(event) => setWeights(event.target.value)} /> : null}
        <Input value={name} aria-label="Merged model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={busy || !ready} data-testid="surgery-merge-check" onClick={() => onRun("preview", spec, name)}>Check compatibility</Button>
        <Button type="button" size="sm" disabled={busy || !ready || !name.trim()} data-testid="surgery-merge-run" onClick={() => onRun("build", spec, name)}>Merge</Button>
      </div>
    </div>
  );
}

export function StackForm({ models, busy, onRun }: SurgeryFormProps) {
  const [model, setModel] = useState("");
  const [ranges, setRanges] = useState("");
  const [name, setName] = useState("");
  const spec = (): ModelSurgerySpec => ({ kind: "stack", model, ranges: parseLayerRanges(ranges) });
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="surgery-stack">
      <ModelSelect label="Model to stack" value={model} onChange={setModel} models={models} placeholder="Choose a model" />
      <Input value={ranges} aria-label="Layer ranges" placeholder="Layer ranges, e.g. 0:20, 8:28" className="w-56" onChange={(event) => setRanges(event.target.value)} />
      <Input value={name} aria-label="Stacked model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
      <Button type="button" size="sm" variant="outline" disabled={busy || !model || !ranges.trim()} data-testid="surgery-stack-plan" onClick={() => onRun("preview", spec, name)}>Preview growth</Button>
      <Button type="button" size="sm" disabled={busy || !model || !ranges.trim() || !name.trim()} data-testid="surgery-stack-run" onClick={() => onRun("build", spec, name)}>Build stacked model</Button>
    </div>
  );
}

export function PruneForm({ models, busy, onRun }: SurgeryFormProps) {
  const platform = useOptionalPlatform();
  const [model, setModel] = useState("");
  const [dataset, setDataset] = useState("");
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState<(typeof MODEL_PRUNE_MODES)[number]>("contiguous");
  const [heal, setHeal] = useState("0");
  const [name, setName] = useState("");
  const spec = (): ModelSurgerySpec => ({ kind: "prune", model, datasetPath: dataset.trim(), targetLayers: Number(target), mode, keepFirst: 0, keepLast: 0, maxLength: 256, healIters: Number(heal) || 0 });
  const ready = Boolean(model) && dataset.trim().startsWith("/") && Number.isInteger(Number(target)) && Number(target) >= 1;
  const choose = async () => {
    const path = await platform?.selectFile();
    if (path) setDataset(path);
  };
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="surgery-prune">
      <ModelSelect label="Model for layer pruning" value={model} onChange={setModel} models={models} placeholder="Choose a model" />
      <Input value={dataset} aria-label="Pruning dataset" placeholder="/path/to/your-data.jsonl" className="w-64" onChange={(event) => setDataset(event.target.value)} />
      {platform ? <Button type="button" size="sm" variant="outline" aria-label="Choose dataset file" onClick={() => void choose()}><FolderOpenIcon className="size-4" /></Button> : null}
      <Input value={target} aria-label="Layers to keep" inputMode="numeric" placeholder="Layers to keep" className="w-32" onChange={(event) => setTarget(event.target.value)} />
      <Select value={mode} onValueChange={(value) => setMode(value as (typeof MODEL_PRUNE_MODES)[number])}>
        <SelectTrigger aria-label="Cut selection" className="w-40"><SelectValue /></SelectTrigger>
        <SelectContent>{MODEL_PRUNE_MODES.map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent>
      </Select>
      <Input value={heal} aria-label="Healing iterations" inputMode="numeric" className="w-24" onChange={(event) => setHeal(event.target.value)} />
      <Input value={name} aria-label="Layer-pruned model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
      <Button type="button" size="sm" variant="outline" disabled={busy || !ready} data-testid="surgery-prune-rank" onClick={() => onRun("preview", spec, name)}>Rank layers</Button>
      <Button type="button" size="sm" disabled={busy || !ready || !name.trim()} data-testid="surgery-prune-run" onClick={() => onRun("build", spec, name)}>Prune</Button>
    </div>
  );
}
