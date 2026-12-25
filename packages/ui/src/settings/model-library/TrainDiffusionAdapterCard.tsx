/**
 * Train → Image adapter (specs/diffusion-adapter-training-row-1559.md): choose a local Stable
 * Diffusion folder and a licensed dataset folder, set the few knobs that make a run reproducible, and
 * start the engine job. The engine validates the model, the dataset license and the adapter format;
 * the finished job's folder holds the adapter, settings, previews and the reloaded-artifact comparison.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { TrainingStateView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";

function wholeNumber(text: string, minimum: number, maximum: number): number | undefined {
  if (!/^\d+$/u.test(text.trim())) return undefined;
  const value = Number(text);
  return value >= minimum && value <= maximum ? value : undefined;
}

export function TrainDiffusionAdapterCard({ state, call }: { state: TrainingStateView; call: TrainCall }) {
  const platform = usePlatform();
  const [modelPath, setModelPath] = useState<string | null>(null);
  const [datasetPath, setDatasetPath] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [rank, setRank] = useState("8");
  const [steps, setSteps] = useState("300");
  const [resolution, setResolution] = useState("256");
  const [seed, setSeed] = useState("1");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const parsed = {
    rank: wholeNumber(rank, 1, 64),
    steps: wholeNumber(steps, 1, 20000),
    resolution: wholeNumber(resolution, 64, 512),
    seed: wholeNumber(seed, 0, 4294967295),
  };
  const valid = parsed.rank !== undefined && parsed.steps !== undefined && parsed.resolution !== undefined && parsed.resolution % 64 === 0 && parsed.seed !== undefined;
  const choose = async (set: (path: string) => void) => {
    setError(null);
    try {
      const path = await platform.selectDirectory();
      if (path) set(path);
    } catch (chooseError) {
      setError(chooseError instanceof Error ? chooseError.message : String(chooseError));
    }
  };
  const start = async () => {
    if (!modelPath || !datasetPath || !name.trim() || !valid) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await call({
        op: "trainDiffusionAdapter",
        modelPath,
        datasetPath,
        name: name.trim(),
        rank: parsed.rank,
        alpha: parsed.rank,
        steps: parsed.steps,
        resolution: parsed.resolution,
        seed: parsed.seed,
      });
      setNote("Started. Progress and the held-out comparison appear in the job list; nothing leaves this Mac.");
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setBusy(false);
    }
  };
  const running = state.jobs.some((job) => job.state === "running" || job.state === "queued");
  return (
    <div className="space-y-2" data-testid="train-diffusion-adapter">
      <div className="text-ui-sm font-medium text-foreground">Image adapter</div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <p className="text-ui-sm leading-5 text-foreground-subtle">
            Train a small LoRA for a local Stable Diffusion 1.x/2.x model (captioned images or paired source/target edits) or a local FLUX.2 Klein
            model (captioned images), from a dataset.json with a license, a provenance and held-out items. The engine refuses other models and
            unlicensed data, then reloads the finished adapter through the Images loader and compares it with the base on the held-out references
            before it counts.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" data-testid="train-diffusion-model" onClick={() => void choose(setModelPath)}>
              Choose model folder
            </Button>
            <span className="max-w-md truncate text-ui-sm text-foreground-subtle">{modelPath ?? "No model folder chosen"}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" data-testid="train-diffusion-dataset" onClick={() => void choose(setDatasetPath)}>
              Choose dataset folder
            </Button>
            <span className="max-w-md truncate text-ui-sm text-foreground-subtle">{datasetPath ?? "No dataset folder chosen"}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input value={name} aria-label="Adapter name" placeholder="Adapter name" className="w-48" onChange={(event) => setName(event.target.value)} />
            <Input value={rank} aria-label="Adapter rank" inputMode="numeric" className="w-20" onChange={(event) => setRank(event.target.value)} />
            <Input value={steps} aria-label="Training steps" inputMode="numeric" className="w-24" onChange={(event) => setSteps(event.target.value)} />
            <Input value={resolution} aria-label="Training resolution" inputMode="numeric" className="w-24" onChange={(event) => setResolution(event.target.value)} />
            <Input value={seed} aria-label="Seed" inputMode="numeric" className="w-28" onChange={(event) => setSeed(event.target.value)} />
            <Button type="button" size="sm" data-testid="train-diffusion-start" disabled={busy || running || !modelPath || !datasetPath || !name.trim() || !valid} onClick={() => void start()}>
              {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              Train image adapter
            </Button>
          </div>
          {!valid ? (
            <p role="alert" className="text-ui-sm text-destructive">
              Rank 1–64, steps 1–20000, a resolution that is a multiple of 64 up to 512, and a seed up to 4294967295.
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
