/**
 * Train a speculative drafter (row 1690, specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md,
 * "Model Lab job"): a shortlist drafter for a local Qwen3 target, trained on the user's own prompt
 * file. Main runs the worker, checks the target is unchanged and adds the drafter to the models
 * folder, where the Engine can load it as the target's drafter.
 */
import { useMemo, useState } from "react";
import { FolderOpenIcon } from "lucide-react";
import type { OrvletEngineModel, ShortlistDrafterRequest, TrainingStateView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { trainableModels } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

const positive = (text: string) => {
  const value = Number(text);
  return Number.isInteger(value) && value > 0 ? value : undefined;
};

export function TrainShortlistDrafter({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const platform = useOptionalPlatform();
  const candidates = useMemo(() => trainableModels(models), [models]);
  const [model, setModel] = useState("");
  const [name, setName] = useState("");
  const [dataset, setDataset] = useState("");
  const [rank, setRank] = useState("128");
  const [shortlist, setShortlist] = useState("128");
  const [denseSteps, setDenseSteps] = useState("1000");
  const [shortlistSteps, setShortlistSteps] = useState("400");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (candidates.length === 0 || !state.addon.assessment?.training.ok) return null;

  const chooseDataset = async () => {
    if (!platform) throw new Error("Choosing a file needs the Orvlet desktop app.");
    const path = await platform.selectFile();
    if (path) setDataset(path);
  };
  const numbers = { rank: positive(rank), candidates: positive(shortlist), denseSteps: positive(denseSteps), shortlistSteps: positive(shortlistSteps) };
  const ready = Boolean(model && name.trim() && dataset && Object.values(numbers).every((value) => value !== undefined));
  const submit = async () => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      const request: ShortlistDrafterRequest = {
        op: "trainDrafter",
        model,
        name: name.trim(),
        datasetPath: dataset,
        rank: numbers.rank!,
        candidates: numbers.candidates!,
        denseSteps: numbers.denseSteps!,
        shortlistSteps: numbers.shortlistSteps!,
      };
      await call(request);
      setNote("Drafter training started. Progress appears under Jobs; the drafter is added to the models folder when it finishes.");
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 border-t border-border px-4 py-3" data-testid="train-shortlist-drafter">
      <div className="text-ui-sm text-foreground">Train a speculative drafter (EAGLE-4 lineage, Qwen3 targets)</div>
      <div className="flex flex-wrap items-end gap-2">
        <Select value={model} onValueChange={setModel}>
          <SelectTrigger aria-label="Drafter target model" className="w-72"><SelectValue placeholder="Choose a Qwen3 model" /></SelectTrigger>
          <SelectContent>{candidates.map((item) => <SelectItem key={item.id} value={item.id}>{item.id}</SelectItem>)}</SelectContent>
        </Select>
        <Input value={name} aria-label="Drafter name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" variant="outline" onClick={() => void chooseDataset().catch((chooseError: unknown) => setError(String(chooseError instanceof Error ? chooseError.message : chooseError)))}>
          <FolderOpenIcon className="size-3.5" />Prompt file
        </Button>
        <span className="text-ui-xs text-foreground-subtle" data-testid="train-drafter-dataset">{dataset ? dataset.split("/").at(-1) : "none"}</span>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-ui-xs text-foreground-subtle">Rank
          <Input value={rank} aria-label="Shortlist rank" className="w-20" inputMode="numeric" onChange={(event) => setRank(event.target.value)} />
        </label>
        <label className="text-ui-xs text-foreground-subtle">Candidates
          <Input value={shortlist} aria-label="Shortlist candidates" className="w-20" inputMode="numeric" onChange={(event) => setShortlist(event.target.value)} />
        </label>
        <label className="text-ui-xs text-foreground-subtle">Drafter steps
          <Input value={denseSteps} aria-label="Drafter training steps" className="w-24" inputMode="numeric" onChange={(event) => setDenseSteps(event.target.value)} />
        </label>
        <label className="text-ui-xs text-foreground-subtle">Shortlist steps
          <Input value={shortlistSteps} aria-label="Shortlist training steps" className="w-24" inputMode="numeric" onChange={(event) => setShortlistSteps(event.target.value)} />
        </label>
        <Button type="button" size="sm" variant="outline" disabled={busy || !ready} data-testid="train-drafter-run" onClick={() => void submit()}>
          Train drafter
        </Button>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        Trains a one-layer shortlist drafter in the EAGLE-4 lineage (independent Orvlet format) on the target's own answers to your prompts (JSONL with prompt or messages rows you are licensed to use), then a low-rank
        candidate head. The target stays frozen and is checked unchanged afterwards. Runs offline; the result reports held-out candidate recall. Load it as the
        target's drafter to speculate; no speedup is promised.
      </p>
      {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
