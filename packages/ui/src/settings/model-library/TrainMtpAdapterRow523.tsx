/**
 * Row 523 (specs/train-mtp-adapters.md, "Train and export product path"): start an MTP-head adapter
 * job on the selected checkpoint's own MTP head from a prepared dataset, and list the MTP adapters
 * Main recorded with a "Load with MTP" action. Main admits the checkpoint and validates the result;
 * this view only sends requests.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  MTP_DEFAULT_HYPERPARAMETERS,
  mtpHyperparametersSchema,
  type MtpAdapterView,
  type PreparedDatasetView,
  type TrainingStateView,
} from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./modelLibraryShared.js";
import { useAction } from "./trainShared.js";
import type { TrainCall } from "./trainCall.js";

export function TrainMtpAdapterStart({
  model,
  prepared,
  name,
  disabled,
  call,
}: {
  model: string;
  prepared: PreparedDatasetView | undefined;
  name: string;
  disabled: boolean;
  call: TrainCall;
}) {
  const { busy, error, note, run } = useAction();
  const [iterations, setIterations] = useState(String(MTP_DEFAULT_HYPERPARAMETERS.iterations));
  const [rank, setRank] = useState(String(MTP_DEFAULT_HYPERPARAMETERS.rank));
  const [learningRate, setLearningRate] = useState(String(MTP_DEFAULT_HYPERPARAMETERS.learningRate));
  const total = Number(iterations);
  const parsed = mtpHyperparametersSchema.safeParse({
    ...MTP_DEFAULT_HYPERPARAMETERS,
    iterations: total,
    saveEvery: Math.max(1, Math.min(MTP_DEFAULT_HYPERPARAMETERS.saveEvery, Number.isInteger(total) ? total : 1)),
    rank: Number(rank),
    learningRate: Number(learningRate),
  });
  const formatOk = prepared?.format === "chat" || prepared?.format === "completions";
  const canStart = Boolean(model && prepared && formatOk && parsed.success && name.trim()) && !disabled && busy === null;
  const start = () =>
    run("start", async () => {
      if (!parsed.success || !prepared) return;
      await call({ op: "startMtpAdapterTraining", model, preparedDatasetId: prepared.id, name: name.trim(), hyperparameters: parsed.data });
      return "Started. Only the MTP head's dense linears train; the model itself is never changed.";
    });
  return (
    <div className="space-y-2" data-testid="train-mtp-start">
      <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
        Trains a LoRA adapter on the checkpoint's own multi-token-prediction head (Qwen3.5 with one MTP layer). The trunk,
        embeddings and output head stay frozen. Main checks the checkpoint before a job starts. A lower loss is not a measured
        speedup.
      </p>
      {prepared && !formatOk ? <p className="text-ui-sm text-destructive">MTP adapter training uses a prepared chat or completions dataset.</p> : null}
      {!prepared ? <p className="text-ui-sm text-foreground-subtle">Prepare a dataset above first; the test split is not used.</p> : null}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Iterations
          <Input value={iterations} aria-label="MTP iterations" className="w-28" inputMode="numeric" onChange={(event) => setIterations(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Rank
          <Input value={rank} aria-label="MTP rank" className="w-20" inputMode="numeric" onChange={(event) => setRank(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Learning rate
          <Input value={learningRate} aria-label="MTP learning rate" className="w-28" onChange={(event) => setLearningRate(event.target.value)} />
        </label>
        <Button type="button" size="sm" disabled={!canStart} data-testid="train-mtp-start-button" onClick={() => void start()}>
          {busy === "start" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
          Start MTP adapter training
        </Button>
      </div>
      {!parsed.success ? <p className="text-ui-xs text-destructive">{parsed.error.issues[0]?.path.join(".")}: {parsed.error.issues[0]?.message}</p> : null}
      {note ? <p className="text-ui-sm text-foreground-subtle">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}

function MtpAdapterRow({ view, state, call }: { view: MtpAdapterView; state: TrainingStateView; call: TrainCall }) {
  const { providerSettingsService } = useServices();
  const { busy, error, note, run } = useAction();
  const record = view.record;
  const load = () =>
    run("load", async () => {
      await providerSettingsService.loadOrvletEngineModel(record.baseModel, undefined, { mtpDepth: 2, mtpAdapter: record.id });
      return `Loaded ${record.baseModel} with native MTP depth 2 and this MTP adapter.`;
    });
  const remove = () => run("delete", async () => void (await call({ op: "deleteMtpAdapter", adapterId: record.id })));
  return (
    <div className="space-y-1 border-t border-border px-4 py-3 first:border-t-0" data-testid="train-mtp-adapter" data-adapter-id={record.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-ui-sm font-medium text-foreground">{record.name}</span>
            <Badge variant="outline">MTP head</Badge>
            <Badge variant="outline">{formatBytes(view.sizeBytes)}</Badge>
          </div>
          <div className="truncate font-mono text-ui-xs text-foreground-subtle">{record.baseModel}</div>
          <div className="text-ui-xs text-foreground-subtle">
            {record.targets.join(", ")} · rank {record.rank} · {record.iterations} iterations
            {record.trainableParameters ? ` · ${record.trainableParameters.toLocaleString("en-US")} trainable parameters` : ""}
            {record.finalTrainLoss !== null ? ` · train loss ${record.finalTrainLoss.toFixed(3)}` : ""}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {busy ? <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" /> : null}
          <Button type="button" size="sm" variant="outline" disabled={busy !== null || !state.engineAvailable} data-testid="train-mtp-adapter-load" onClick={() => void load()}>
            Load with MTP
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void remove()}>
            Delete
          </Button>
        </div>
      </div>
      {note ? <p className="text-ui-xs text-foreground-subtle">{note}</p> : null}
      {error ? <p role="alert" className="text-ui-xs text-destructive">{error}</p> : null}
    </div>
  );
}

export function TrainMtpAdaptersCard({ state, call }: { state: TrainingStateView; call: TrainCall }) {
  const views = state.mtpAdapters ?? [];
  if (views.length === 0) return null;
  return (
    <SettingsGroupCard>
      <div className="px-4 pt-3 text-ui-sm font-medium text-foreground">MTP head adapters</div>
      <div data-testid="train-mtp-adapters">
        {views.map((view) => (
          <MtpAdapterRow key={view.record.id} view={view} state={state} call={call} />
        ))}
      </div>
    </SettingsGroupCard>
  );
}
