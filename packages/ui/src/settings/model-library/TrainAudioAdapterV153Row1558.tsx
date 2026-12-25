/**
 * Train → Audio adapter (specs/audio-adapter-training-v153-row-1558.md): one qualified local route,
 * speech-recognition LoRA with a rights-and-split manifest. Main admits the manifest, trains, reloads
 * the artifacts, and returns provenance; this card only collects paths and shows what Main returned.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  AUDIO_TRAINING_ROUTES,
  AUDIO_TRAINING_ROUTE_IDS,
  type AudioAdapterTrainingOutcome,
  type AudioTrainingRouteId,
} from "@orvlet/shared/train-and-export";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";

const percent = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);

const formatDelta = (value: number | null) => (value === null ? "n/a" : `${value > 0 ? "+" : ""}${(value * 100).toFixed(2)} points`);

export function TrainAudioAdapterV153Row1558({ call, disabled }: { call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const [routeId, setRouteId] = useState<AudioTrainingRouteId>("local-mlx-whisper-lora");
  const [manifestPath, setManifestPath] = useState("");
  const [modelDirectory, setModelDirectory] = useState("");
  const [name, setName] = useState("speech-adapter");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [outcome, setOutcome] = useState<AudioAdapterTrainingOutcome>();
  const route = AUDIO_TRAINING_ROUTES[routeId];

  const run = async () => {
    setBusy(true);
    setError(undefined);
    setOutcome(undefined);
    try {
      const result = await call({ op: "trainAudioAdapter", routeId, manifestPath, modelDirectory, name: name.trim() });
      if (!result.ok) throw new Error(result.error ?? "Training did not start.");
      setOutcome(result.audioTraining);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-3 px-4 py-3" data-testid="train-audio-adapter">
        <div className="text-ui-sm font-medium text-foreground">Audio adapter (speech recognition)</div>
        <p className="text-ui-sm leading-5 text-foreground-subtle">
          Train a LoRA adapter for a local Whisper model from licensed paired audio. The manifest must name each clip&apos;s license, source speaker,
          recording session and split; Orvlet checks file digests, sample rate and leakage between training and test before anything runs, then
          reloads the trained and fused artifacts to measure word error rate on the held-out clips. The add-on Python needs mlx-audio.
        </p>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Route
          <Select value={routeId} onValueChange={(value) => setRouteId(value as AudioTrainingRouteId)}>
            <SelectTrigger aria-label="Audio training route">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUDIO_TRAINING_ROUTE_IDS.map((id) => (
                <SelectItem key={id} value={id}>
                  {id}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        {route.unsupportedReason ? <p className="text-ui-sm text-foreground-subtle">Not available: {route.unsupportedReason}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={async () => {
              const path = await platform.selectFile();
              if (path) setManifestPath(path);
            }}
          >
            Choose manifest
          </Button>
          <span className="break-all text-ui-xs text-foreground-subtle">{manifestPath || "No manifest chosen"}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={async () => {
              const path = await platform.selectDirectory();
              if (path) setModelDirectory(path);
            }}
          >
            Choose speech model folder
          </Button>
          <span className="break-all text-ui-xs text-foreground-subtle">{modelDirectory || "No model folder chosen"}</span>
        </div>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Name
          <Input value={name} onChange={(event) => setName(event.target.value)} aria-label="Audio adapter name" />
        </label>
        <Button size="sm" disabled={disabled || busy || !manifestPath || !modelDirectory || !name.trim()} onClick={() => void run()}>
          {busy ? <Loader2Icon className="mr-1 size-3.5 animate-spin" aria-hidden /> : null}
          Check and train
        </Button>
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        {outcome?.status === "rejected" ? (
          <div role="alert" className="space-y-1 text-ui-sm text-destructive" data-testid="train-audio-rejections">
            <div>Rejected before training ({outcome.stage}):</div>
            <ul className="list-disc pl-5">
              {outcome.rejections.slice(0, 20).map((item, index) => (
                <li key={`${item.code}-${item.clipId ?? index}`}>
                  {item.code}
                  {item.clipId ? ` (${item.clipId})` : ""}: {item.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {outcome?.status === "failed" ? (
          <p role="alert" className="text-ui-sm text-destructive">
            Failed at {outcome.stage}: {outcome.message}
          </p>
        ) : null}
        {outcome?.status === "completed" ? (
          <div className="space-y-1 text-ui-sm text-foreground" data-testid="train-audio-result">
            <div>
              Word error on {outcome.provenance.measurements.base.clips} held-out clips: base {percent(outcome.provenance.measurements.base.normalizedWer)}, adapter after reload{" "}
              {percent(outcome.provenance.measurements.adapterReloaded.normalizedWer)}
              {outcome.provenance.measurements.fusedReloaded ? `, fused after reload ${percent(outcome.provenance.measurements.fusedReloaded.normalizedWer)}` : ""}.
            </div>
            <div className="text-foreground-subtle" data-testid="train-audio-evidence">
              Model {outcome.provenance.model.id} at {outcome.provenance.model.revision.slice(0, 19)} ({outcome.provenance.model.revisionSource}). Held-out speakers:{" "}
              {outcome.provenance.heldOutEvidence.testSpeakers}, {outcome.provenance.heldOutEvidence.speakerDisjoint ? "none shared with training" : "some shared with training"}. Voice consent:{" "}
              {outcome.provenance.consent.status}.
            </div>
            <div className="text-foreground-subtle" data-testid="train-audio-comparison">
              Adapter versus base, normalized word error {formatDelta(outcome.provenance.comparison.normalized.delta)} (95% interval {formatDelta(outcome.provenance.comparison.normalized.ci95Low)} to{" "}
              {formatDelta(outcome.provenance.comparison.normalized.ci95High)}):{" "}
              {outcome.provenance.comparison.normalized.significantImprovement ? "a significant improvement" : "not a significant difference"}.
            </div>
            <div className="text-foreground-subtle">Provenance and artifacts: {outcome.outputDirectory}</div>
            {outcome.provenance.limits.map((limit) => (
              <div key={limit} className="text-ui-xs text-foreground-subtle">
                {limit}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
