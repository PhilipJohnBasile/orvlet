import { useState } from "react";
import type { TemporalAdmission, TemporalCheckpointQualificationRecord, TemporalClipManifest, TemporalQualificationRecord, TrainingRequest } from "@orvlet/shared/train-and-export";
import { TEMPORAL_ROUTES } from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";

const isCheckpointRecord = (record: TemporalQualificationRecord | TemporalCheckpointQualificationRecord): record is TemporalCheckpointQualificationRecord =>
  record.format === "orvlet.temporal-checkpoint-adapter-qualification-record";

const routeKey = (route: { checkpointId: string; backend: string }) => `${route.checkpointId}::${route.backend}`;

/** Video and joint audio/video adapter admission and qualification (specs/train-temporal-adapters-v153-row-1560.md). */
export function TrainTemporalAdaptersV153Row1560({ call, disabled }: { call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const [manifestPath, setManifestPath] = useState<string>();
  const [manifest, setManifest] = useState<TemporalClipManifest>();
  const [route, setRoute] = useState(routeKey(TEMPORAL_ROUTES[0]!));
  const [target, setTarget] = useState<"local" | "external">("local");
  const [fields, setFields] = useState({ rank: "4", steps: "300", batchSize: "8", learningRate: "0.003" });
  const [encoders, setEncoders] = useState({ video: "orvlet-raw-latent-v1", audio: "orvlet-frame-aligned-audio-features-v1", text: "" });
  const [admission, setAdmission] = useState<TemporalAdmission>();
  const [record, setRecord] = useState<TemporalQualificationRecord | TemporalCheckpointQualificationRecord>();
  const [sequence, setSequence] = useState(0);
  const [busy, setBusy] = useState<"manifest" | "review" | "qualify">();
  const [error, setError] = useState<string>();
  const selected = TEMPORAL_ROUTES.find((candidate) => routeKey(candidate) === route) ?? TEMPORAL_ROUTES[0]!;

  const run = async (kind: "manifest" | "review" | "qualify", work: () => Promise<void>) => {
    setBusy(kind);
    setError(undefined);
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(undefined);
    }
  };
  const chooseManifest = () =>
    run("manifest", async () => {
      const path = await platform.selectFile();
      if (!path) return;
      const result = await call({ op: "loadTemporalClipManifest", path });
      if (!result.ok || !result.temporalManifest) throw new Error(result.error ?? "Main returned no manifest.");
      setManifestPath(path);
      setManifest(result.temporalManifest);
      setAdmission(undefined);
      setRecord(undefined);
    });
  const request = (): Extract<TrainingRequest, { op: "reviewTemporalAdapterPlan" }>["plan"] | undefined => {
    if (!manifest) return undefined;
    return {
      route: { checkpointId: selected.checkpointId, backend: selected.backend },
      target,
      clips: [...manifest.clips],
      encoders: { video: encoders.video.trim(), audio: encoders.audio.trim() || null, text: encoders.text.trim() || null },
      hyperparameters: {
        rank: Number(fields.rank),
        steps: Number(fields.steps),
        batchSize: Number(fields.batchSize),
        learningRate: Number(fields.learningRate),
      },
      seed: 0,
    };
  };
  const review = () =>
    run("review", async () => {
      const plan = request();
      if (!plan) return;
      const result = await call({ op: "reviewTemporalAdapterPlan", plan });
      if (!result.ok || !result.temporalAdmission) throw new Error(result.error ?? "Main returned no admission.");
      setAdmission(result.temporalAdmission);
      setRecord(undefined);
      setSequence((value) => value + 1);
    });
  const qualify = () =>
    run("qualify", async () => {
      const plan = request();
      if (!plan) return;
      const result = await call({ op: "qualifyTemporalAdapterRoute", plan });
      if (!result.ok) throw new Error(result.error ?? "Qualification failed.");
      setAdmission(result.temporalAdmission);
      setRecord(result.temporalQualification);
      setSequence((value) => value + 1);
    });

  const idle = busy === undefined && !disabled;
  return (
    <SettingsGroupCard>
      <div className="space-y-3 px-4 py-3" data-testid="train-temporal">
        <div className="text-ui-sm font-medium text-foreground">Video and audio adapters</div>
        <p className="text-ui-sm text-foreground-subtle">
          Check licensed, frame-aligned clips against one exact checkpoint and backend before any training. Two routes train on this Mac: Orvlet's small reference denoiser and the pinned public LTX-Video 0.9.1 checkpoint with PyTorch on Metal. Other routes are refused or listed as external compute.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={!idle} data-testid="train-temporal-manifest" onClick={() => void chooseManifest()}>
            Choose clip manifest (JSON)…
          </Button>
          {manifestPath ? (
            <span className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid="train-temporal-manifest-path">
              {manifestPath} · {manifest?.clips.length ?? 0} clips
            </span>
          ) : null}
        </div>
        <div className="grid max-w-xl gap-2">
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Checkpoint and backend
            <Select
              value={route}
              onValueChange={(value) => {
                setRoute(value);
                const next = TEMPORAL_ROUTES.find((candidate) => routeKey(candidate) === value);
                if (!next) return;
                setEncoders({ video: next.encoders.video, audio: next.encoders.audio ?? "", text: next.encoders.text ?? "" });
                if (next.worker === "ltx-torch-mps") setFields({ rank: "16", steps: "400", batchSize: "4", learningRate: "0.0002" });
                else if (next.worker === "reference-mlx") setFields({ rank: "4", steps: "300", batchSize: "8", learningRate: "0.003" });
                setAdmission(undefined);
                setRecord(undefined);
              }}
            >
              <SelectTrigger aria-label="Temporal route" data-testid="train-temporal-route">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TEMPORAL_ROUTES.map((candidate) => (
                  <SelectItem key={routeKey(candidate)} value={routeKey(candidate)}>
                    {candidate.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            Where it runs
            <Select value={target} onValueChange={(value) => setTarget(value as "local" | "external")}>
              <SelectTrigger aria-label="Compute target" data-testid="train-temporal-target">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="local">This Mac</SelectItem>
                <SelectItem value="external">My own external compute</SelectItem>
              </SelectContent>
            </Select>
          </label>
          {(["video", "audio", "text"] as const).map((name) => (
            <label key={name} className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              {name === "video" ? "Video encoder" : name === "audio" ? "Audio encoder (blank for none)" : "Text encoder (blank for none)"}
              <Input value={encoders[name]} aria-label={`${name} encoder`} data-testid={`train-temporal-encoder-${name}`} onChange={(event) => setEncoders({ ...encoders, [name]: event.target.value })} />
            </label>
          ))}
          <div className="grid grid-cols-2 gap-2">
            {(["rank", "steps", "batchSize", "learningRate"] as const).map((name) => (
              <label key={name} className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
                {name === "batchSize" ? "Batch size" : name === "learningRate" ? "Learning rate" : name === "rank" ? "Rank" : "Steps"}
                <Input value={fields[name]} inputMode="decimal" aria-label={name} data-testid={`train-temporal-${name}`} onChange={(event) => setFields({ ...fields, [name]: event.target.value })} />
              </label>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" disabled={!idle || !manifest} data-testid="train-temporal-review" onClick={() => void review()}>
            Review plan
          </Button>
          <Button type="button" size="sm" disabled={!idle || !manifest || !(admission?.admitted && admission.route?.status === "qualified")} data-testid="train-temporal-qualify" onClick={() => void qualify()}>
            {busy === "qualify" ? "Training…" : "Train and qualify"}
          </Button>
        </div>
        {error ? <p role="alert" className="text-ui-sm text-destructive" data-testid="train-temporal-error">{error}</p> : null}
        {admission ? (
          <div className="space-y-1 text-ui-sm" data-testid="train-temporal-admission" data-sequence={sequence} data-admitted={admission.admitted} data-status={admission.route?.status ?? "unknown"}>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={admission.admitted ? "secondary" : "destructive"}>{admission.admitted ? "Admitted" : `${admission.issues.length} refusal${admission.issues.length === 1 ? "" : "s"}`}</Badge>
              {admission.route ? <Badge variant="outline">{admission.route.status}</Badge> : null}
              <span className="text-foreground-subtle">{admission.summary.trainClips} train · {admission.summary.heldoutClips} held-out clips</span>
            </div>
            <ul className="list-disc space-y-0.5 pl-5" data-testid="train-temporal-issues">
              {admission.issues.map((issue, index) => (
                <li key={`${issue.code}-${issue.clipId ?? ""}-${index}`} data-code={issue.code}>
                  {issue.message}
                </li>
              ))}
            </ul>
            {admission.externalRequirements ? (
              <div data-testid="train-temporal-external" className="rounded-md border border-border p-2">
                <div className="font-medium">{admission.externalRequirements.summary}</div>
                <ul className="list-disc pl-5">
                  {admission.externalRequirements.requires.map((line) => <li key={line}>{line}</li>)}
                  {admission.externalRequirements.notOnThisMac.map((line) => <li key={line}>{line}</li>)}
                </ul>
                <p className="text-ui-xs text-foreground-subtle">These are planning facts, not measurements made by Orvlet.</p>
              </div>
            ) : null}
          </div>
        ) : null}
        {record && isCheckpointRecord(record) ? (
          <div className="space-y-1 text-ui-sm" data-testid="train-temporal-record" data-qualified={record.verdict.qualified}>
            <Badge variant={record.verdict.qualified ? "secondary" : "destructive"}>{record.verdict.qualified ? "Qualified" : "Not qualified"}</Badge>
            <p data-testid="train-temporal-losses">
              Held-out loss {record.report.heldout.baseLoss.toFixed(5)} → {record.report.heldout.adapterLoss.toFixed(5)} ({(record.report.heldout.improvement * 100).toFixed(1)}% better) · reloaded {record.independentReload.adapterLoss.toFixed(5)} · reversed frames {record.report.controls.reversedFramesAdapterLoss.toFixed(5)} · wrong caption {record.report.controls.mismatchedTextAdapterLoss.toFixed(5)}
            </p>
            <p className="text-foreground-subtle" data-testid="train-temporal-sync">
              Audio sync measured on {record.report.alignment.clips.filter((clip) => clip.sync).length} decoded mp4 clips; audio shifted {record.report.alignment.audioShiftControl.shiftFrames} frames measured as {record.report.alignment.audioShiftControl.measured?.offsetFrames.toFixed(2) ?? "unmeasured"}.
            </p>
            <p className="text-foreground-subtle">Checkpoint {record.route.checkpointId} at revision {record.checkpoint.revision.slice(0, 12)}, transformer {record.checkpoint.transformerSha256.slice(0, 12)}.</p>
            {record.verdict.failures.map((failure) => <p key={failure} className="text-destructive">{failure}</p>)}
            <p className="break-all font-mono text-ui-xs text-foreground-subtle">{record.directory}</p>
          </div>
        ) : record ? (
          <div className="space-y-1 text-ui-sm" data-testid="train-temporal-record" data-qualified={record.verdict.qualified}>
            <Badge variant={record.verdict.qualified ? "secondary" : "destructive"}>{record.verdict.qualified ? "Qualified" : "Not qualified"}</Badge>
            <p data-testid="train-temporal-losses">
              Held-out loss {record.report.heldout.baseLoss.toFixed(5)} → {record.report.heldout.adapterLoss.toFixed(5)} ({(record.report.heldout.improvement * 100).toFixed(1)}% better) · reloaded {record.independentReload.adapterLoss.toFixed(5)} · audio shifted {record.report.alignment.audioShiftedByThreeFramesLoss.toFixed(5)}
            </p>
            {record.verdict.failures.map((failure) => <p key={failure} className="text-destructive">{failure}</p>)}
            <p className="break-all font-mono text-ui-xs text-foreground-subtle">{record.directory}</p>
          </div>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
