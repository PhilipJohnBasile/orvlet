/**
 * Train → Runner training jobs → FLUX.2 Klein image adapter (row 1559, specs/diffusion-adapter-training-row-1559.md,
 * "Runner route"): the local base and dataset folders, the runner's copy of the base, and the training
 * settings. Main checks that the runner's base has the same fingerprint before anything is sent, and the
 * imported adapter is accepted only after the engine re-evaluates it on this Mac.
 */
import { useState } from "react";
import type { RunnerTrainingJob, RunnerTrainingWorkload } from "@orvlet/shared/train-and-export";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";

const integer = (value: string, fallback: number) => (Number.isInteger(Number(value)) ? Number(value) : fallback);

export function useImageWorkload() {
  const [modelPath, setModelPath] = useState<string | null>(null);
  const [datasetPath, setDatasetPath] = useState<string | null>(null);
  const [runnerModelPath, setRunnerModelPath] = useState("");
  const [steps, setSteps] = useState("60");
  const [rank, setRank] = useState("8");
  const [resolution, setResolution] = useState("256");
  const [device, setDevice] = useState<"cpu" | "cuda" | "mps">("cpu");
  const ready = Boolean(modelPath && datasetPath && /^\/[A-Za-z0-9._/+@-]+$/u.test(runnerModelPath.trim()) && integer(steps, 0) >= 1 && integer(rank, 0) >= 1 && integer(resolution, 0) % 64 === 0);
  const workload = (): Extract<RunnerTrainingWorkload, { kind: "diffusion-lora" }> => ({
    kind: "diffusion-lora",
    modelPath: modelPath ?? "",
    runnerModelPath: runnerModelPath.trim(),
    datasetPath: datasetPath ?? "",
    rank: integer(rank, 8),
    alpha: integer(rank, 8),
    steps: integer(steps, 60),
    learningRate: 0.0001,
    resolution: integer(resolution, 256),
    seed: 0,
    device,
    dtype: device === "cpu" ? "bfloat16" : "float32",
    gradientCheckpointing: false,
  });
  return { modelPath, setModelPath, datasetPath, setDatasetPath, runnerModelPath, setRunnerModelPath, steps, setSteps, rank, setRank, resolution, setResolution, device, setDevice, ready, workload };
}

export function ImageWorkloadFields({ state, disabled, onChange }: { state: ReturnType<typeof useImageWorkload>; disabled: boolean; onChange: () => void }) {
  const platform = usePlatform();
  const pick = (set: (path: string) => void) => () =>
    void platform.selectDirectory().then((path) => {
      if (path) {
        set(path);
        onChange();
      }
    });
  return (
    <div className="space-y-2" data-testid="runner-image-workload">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={disabled} data-testid="runner-image-model" onClick={pick(state.setModelPath)}>
          FLUX.2 Klein folder on this Mac
        </Button>
        <span className="truncate font-mono text-ui-xs text-foreground-subtle">{state.modelPath ?? "None"}</span>
        <Button type="button" size="sm" variant="outline" disabled={disabled} data-testid="runner-image-dataset" onClick={pick(state.setDatasetPath)}>
          Dataset folder
        </Button>
        <span className="truncate font-mono text-ui-xs text-foreground-subtle">{state.datasetPath ?? "None"}</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="The same FLUX.2 Klein folder on the runner" placeholder="/path/on/the/runner/FLUX.2-klein-4B" value={state.runnerModelPath} onChange={(event) => { state.setRunnerModelPath(event.target.value); onChange(); }} className="w-96 font-mono" />
        <Input aria-label="Training steps" value={state.steps} onChange={(event) => state.setSteps(event.target.value)} className="w-20" inputMode="numeric" />
        <Input aria-label="Adapter rank" value={state.rank} onChange={(event) => state.setRank(event.target.value)} className="w-16" inputMode="numeric" />
        <Input aria-label="Resolution" value={state.resolution} onChange={(event) => state.setResolution(event.target.value)} className="w-20" inputMode="numeric" />
        <Select value={state.device} onValueChange={(value) => state.setDevice(value as "cpu" | "cuda" | "mps")}>
          <SelectTrigger className="w-40" aria-label="Runner device">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="cpu">Runner CPU</SelectItem>
            <SelectItem value="cuda">Runner NVIDIA GPU</SelectItem>
            <SelectItem value="mps">Runner Apple GPU</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        The runner needs Python with PyTorch and Diffusers (its ORVLET_TRAIN_PYTHON) and its own copy of the base; the base is checked, never uploaded.
      </p>
    </div>
  );
}

export function EvaluationLine({ evaluation }: { evaluation: NonNullable<RunnerTrainingJob["evaluation"]> }) {
  return (
    <p className={evaluation.improved ? "text-ui-xs" : "text-ui-xs text-destructive"} data-testid="runner-job-evaluation">
      {evaluation.improved ? "Accepted on this Mac" : "Not accepted on this Mac"}: held-out flow loss {evaluation.baseLoss.toFixed(4)} → {evaluation.adapterLoss.toFixed(4)}, pixel error{" "}
      {evaluation.basePixelMSE.toFixed(4)} → {evaluation.adapterPixelMSE.toFixed(4)}
      {evaluation.zeroScaleIdentity ? "; scale 0 reproduces the base" : "; scale-0 identity failed"}.
    </p>
  );
}
