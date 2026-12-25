/**
 * Train → Vision-language adapter (specs/train-vision-language-adapters-row1557.md, "Product path"):
 * a local LoRA adapter for a supported vision-language model from licensed image/text records. The
 * job, its Stop/Resume and its independent evaluation appear in Jobs. Image/text only; no video and
 * no remote route. The GRPO method (row 1635, specs/train-vlm-grpo-row-1635.md) trains on image
 * questions with verifiable answers instead of fixed responses.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  isTrainingJobActive,
  VLM_DEFAULT_HYPERPARAMETERS,
  VLM_DEFAULT_REPLAY_RESPONSES,
  VLM_GRPO_DEFAULT_HYPERPARAMETERS,
  VLM_GRPO_QUALIFIED_ARCHITECTURES,
  VLM_QUALIFIED_ARCHITECTURES,
  vlmGrpoHyperparametersSchema,
  vlmGrpoRewardScriptSchema,
  vlmHyperparametersSchema,
  type OrvletEngineModel,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { trainableModels } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

export function TrainVisionLanguageCard({ models, state, call }: { models: readonly OrvletEngineModel[]; state: TrainingStateView; call: TrainCall }) {
  const platform = usePlatform();
  const candidates = trainableModels(models);
  const supported = state.addon.assessment?.visionLanguage;
  const [method, setMethod] = useState<"sft" | "grpo">("sft");
  const [model, setModel] = useState("");
  const [directory, setDirectory] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [rank, setRank] = useState(String(VLM_DEFAULT_HYPERPARAMETERS.rank));
  const [iterations, setIterations] = useState(String(VLM_DEFAULT_HYPERPARAMETERS.iterations));
  const [learningRate, setLearningRate] = useState(String(VLM_DEFAULT_HYPERPARAMETERS.learningRate));
  const [rewardScript, setRewardScript] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = state.jobs.some(isTrainingJobActive);

  const grpo = method === "grpo";
  const defaults = grpo ? VLM_GRPO_DEFAULT_HYPERPARAMETERS : VLM_DEFAULT_HYPERPARAMETERS;
  const candidate = {
    ...defaults,
    rank: Number(rank),
    alpha: grpo ? Number(rank) * 2 : Number(rank),
    iterations: Number(iterations),
    learningRate: Number(learningRate),
  };
  const parsed = grpo ? vlmGrpoHyperparametersSchema.safeParse(candidate) : vlmHyperparametersSchema.safeParse(candidate);
  const chooseMethod = (next: string) => {
    const value = next === "grpo" ? "grpo" : "sft";
    const nextDefaults = value === "grpo" ? VLM_GRPO_DEFAULT_HYPERPARAMETERS : VLM_DEFAULT_HYPERPARAMETERS;
    setMethod(value);
    setRank(String(nextDefaults.rank));
    setIterations(String(nextDefaults.iterations));
    setLearningRate(String(nextDefaults.learningRate));
  };
  const scriptName = rewardScript.trim();
  const scriptValid = !grpo || scriptName === "" || vlmGrpoRewardScriptSchema.safeParse(scriptName).success;
  const canStart = Boolean(supported?.ok && model && directory && name.trim() && parsed.success && scriptValid && !running && !busy);

  const chooseDirectory = async () => {
    setError(null);
    const path = await platform.selectDirectory();
    if (!path) return;
    setDirectory(path);
    if (!name) setName(`${(path.split("/").filter(Boolean).at(-1) ?? "vision").toLowerCase()}-vlm`);
  };
  const start = async () => {
    if (!parsed.success || !directory) return;
    setBusy(true);
    setError(null);
    try {
      if (grpo) {
        const hyperparameters = vlmGrpoHyperparametersSchema.parse(parsed.data);
        await call({
          op: "startVisionLanguageGrpoTraining",
          model,
          datasetDirectory: directory,
          name: name.trim(),
          hyperparameters,
          ...(scriptName ? { rewardScript: scriptName } : {}),
        });
      } else {
        const hyperparameters = vlmHyperparametersSchema.parse(parsed.data);
        await call({ op: "startVisionLanguageTraining", model, datasetDirectory: directory, name: name.trim(), hyperparameters, replayResponses: VLM_DEFAULT_REPLAY_RESPONSES });
      }
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-3 px-4 py-3" data-testid="train-vlm">
        <div className="text-ui-sm font-medium text-foreground">Vision-language adapter</div>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Method
          <Select value={method} onValueChange={chooseMethod}>
            <SelectTrigger aria-label="Vision-language training method" className="w-full max-w-lg" data-testid="train-vlm-method">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="sft">Supervised (image/text pairs)</SelectItem>
              <SelectItem value="grpo">GRPO (image questions with verifiable answers)</SelectItem>
            </SelectContent>
          </Select>
        </label>
        {grpo ? (
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="train-vlm-grpo-help">
            Samples several answers per image question from the current model ({VLM_GRPO_QUALIFIED_ARCHITECTURES.join(", ")}), scores each with the
            record&apos;s verifiable reward (exact answer, regular expression, JSON check or your reward script), and updates a LoRA adapter on the language model from within-question relative rewards. The vision encoder
            stays frozen. Afterwards Orvlet reloads the adapter in a fresh process, compares held-out reward with the base model and asks one image
            question. The folder holds train.jsonl, eval.jsonl and the images; a record may show the model up to four images.
          </p>
        ) : null}
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" hidden={grpo}>
          Trains a LoRA adapter on the language model of a supported vision-language model ({VLM_QUALIFIED_ARCHITECTURES.join(", ")}) from licensed image/text
          records. The vision encoder stays frozen. Afterwards Orvlet reloads the adapter in a fresh process and measures image-grounded answers and text
          regressions on held-out records. The folder holds train.jsonl, eval-image.jsonl, eval-text.jsonl and the images. Image/text only; video and remote
          training are not available.
        </p>
        {supported && !supported.ok ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="train-vlm-unavailable">
            {supported.reason}
          </p>
        ) : null}
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Vision-language model
          <Select value={model} onValueChange={setModel}>
            <SelectTrigger aria-label="Vision-language model" className="w-full max-w-lg" data-testid="train-vlm-model">
              <SelectValue placeholder={candidates.length === 0 ? "No MLX model in the Library" : "Choose an MLX model"} />
            </SelectTrigger>
            <SelectContent>
              {candidates.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="train-vlm-choose" onClick={() => void chooseDirectory()}>
            Choose dataset folder…
          </Button>
          {directory ? <span className="break-all font-mono text-ui-xs text-foreground-subtle">{directory}</span> : null}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
            LoRA rank
            <Input value={rank} aria-label="Vision-language LoRA rank" className="w-24" onChange={(event) => setRank(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
            Iterations
            <Input value={iterations} aria-label="Vision-language iterations" className="w-24" onChange={(event) => setIterations(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
            Learning rate
            <Input value={learningRate} aria-label="Vision-language learning rate" className="w-28" onChange={(event) => setLearningRate(event.target.value)} />
          </label>
          {grpo ? (
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Reward script (optional)
              <Input
                value={rewardScript}
                placeholder="reward.py"
                aria-label="Vision-language reward script"
                className="w-40"
                data-testid="train-vlm-reward-script"
                onChange={(event) => setRewardScript(event.target.value)}
              />
            </label>
          ) : null}
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Adapter name
            <Input value={name} aria-label="Vision-language adapter name" className="w-64" onChange={(event) => setName(event.target.value)} />
          </label>
          <Button type="button" size="sm" disabled={!canStart} data-testid="train-vlm-start" onClick={() => void start()}>
            {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
            Start vision-language training
          </Button>
        </div>
        {!scriptValid ? (
          <p className="text-ui-xs text-destructive">The reward script must be the name of a .py file directly inside the dataset folder.</p>
        ) : null}
        {grpo && scriptName && scriptValid ? (
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle" data-testid="train-vlm-reward-script-note">
            Records with reward type &quot;script&quot; are scored by {scriptName}, run by the add-on Python with network access denied. It is your own
            code and runs with your file permissions.
          </p>
        ) : null}
        {!parsed.success ? <p className="text-ui-xs text-destructive">{parsed.error.issues[0]?.message ?? "A setting is out of range."}</p> : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="train-vlm-error">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
