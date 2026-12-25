/**
 * Train → Palettize a sentence encoder for Core ML (specs/coreml-palettization-row-1185.md): post-training
 * k-means or training-aware lookup tables through the Python add-on, with every fifth sentence of the
 * chosen text file held out for the quality report.
 */
import { useMemo, useState } from "react";
import {
  COREML_PALETTIZE_BITS,
  COREML_PALETTIZE_GROUP_SIZES,
  type CoremlPalettizeMode,
  type OrvletEngineModel,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { coremlPalettizableModels, useAction } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

export function PalettizeCoreml({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const candidates = useMemo(() => coremlPalettizableModels(models), [models]);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [mode, setMode] = useState<CoremlPalettizeMode>("ptq");
  const [bits, setBits] = useState<(typeof COREML_PALETTIZE_BITS)[number]>(4);
  const [groupSize, setGroupSize] = useState<(typeof COREML_PALETTIZE_GROUP_SIZES)[number]>(32);
  const [textPath, setTextPath] = useState("");
  const [steps, setSteps] = useState("40");
  const { busy, error, run } = useAction();
  const capability = state.addon.assessment?.coremlPalettization;
  if (candidates.length === 0) return null;
  const parsedSteps = Number.parseInt(steps, 10);
  const stepsValid = mode === "ptq" || (Number.isInteger(parsedSteps) && parsedSteps >= 1 && parsedSteps <= 5000);
  const ready = Boolean(capability?.ok) && Boolean(model) && name.trim().length > 0 && textPath.trim().startsWith("/") && stepsValid;
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-palettize-coreml">
      <div className="text-ui-sm text-foreground">Palettize a sentence encoder for Core ML (Python add-on)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={model} onValueChange={setModel}>
          <SelectTrigger aria-label="Sentence encoder" className="w-72">
            <SelectValue placeholder="Choose a safetensors embedding model" />
          </SelectTrigger>
          <SelectContent>
            {candidates.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={mode} onValueChange={(value) => setMode(value as CoremlPalettizeMode)}>
          <SelectTrigger aria-label="Palettization method" className="w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="ptq">Post-training k-means</SelectItem>
            <SelectItem value="trainingAware">Training-aware (differentiable k-means)</SelectItem>
          </SelectContent>
        </Select>
        <Select value={String(bits)} onValueChange={(value) => setBits(Number(value) as (typeof COREML_PALETTIZE_BITS)[number])}>
          <SelectTrigger aria-label="Palette bits" className="w-24"><SelectValue /></SelectTrigger>
          <SelectContent>{COREML_PALETTIZE_BITS.map((value) => <SelectItem key={value} value={String(value)}>{value}-bit</SelectItem>)}</SelectContent>
        </Select>
        <Select value={String(groupSize)} onValueChange={(value) => setGroupSize(Number(value) as (typeof COREML_PALETTIZE_GROUP_SIZES)[number])}>
          <SelectTrigger aria-label="Palette grouping" className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            {COREML_PALETTIZE_GROUP_SIZES.map((value) => (
              <SelectItem key={value} value={String(value)}>{value === 0 ? "one table per tensor" : `group ${value}`}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        {mode === "trainingAware" ? (
          <Input value={steps} aria-label="Training steps" inputMode="numeric" className="w-24" onChange={(event) => setSteps(event.target.value)} />
        ) : null}
        <Input value={textPath} aria-label="Sentence file" placeholder="/path/to/sentences.txt" className="w-72" onChange={(event) => setTextPath(event.target.value)} />
        <Input value={name} aria-label="Palettized model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" disabled={busy !== null || !ready} data-testid="train-palettize-coreml-run" onClick={() => void run("palettize-coreml", async () => void (await call({
          op: "palettizeCoreml",
          model,
          name: name.trim(),
          mode,
          bits,
          groupSize,
          textPath: textPath.trim(),
          ...(mode === "trainingAware" ? { steps: parsedSteps } : {}),
        })))}>
          {mode === "trainingAware" ? "Palettize with training" : "Palettize"}
        </Button>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        {mode === "trainingAware"
          ? "Differentiable k-means (coremltools DKM) learns the lookup tables while distilling the encoder's sentence vectors on your text; usually closer to the original, but every step re-clusters every weight, so a 22M-parameter encoder needs several minutes for 40 steps."
          : "k-means clusters each weight into 2^bits values after conversion (coremltools, no training data); grouped tables keep more quality than one table per tensor."}
        {" "}Every fifth line of the sentence file is held out and never calibrated or trained on; the job reports the reloaded model's held-out cosine to the fp32 encoder, the fp16 Core ML baseline, sizes and the anticipated Neural Engine placement. Lossy: keep the source model.
        {capability && !capability.ok ? ` ${capability.reason}` : ""}
      </p>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
