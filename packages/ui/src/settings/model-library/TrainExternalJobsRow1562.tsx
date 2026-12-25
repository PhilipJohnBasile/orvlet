/**
 * Train → External training jobs (specs/external-training-jobs-row-1562.md): explicit provider
 * profiles, a reviewed upload approval, submit, monitor, cancel, reconcile and artifact retention.
 * Nothing contacts a provider until the user presses Submit; the credential is never shown again.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { ExternalTrainingJob, ExternalTrainingReview, ExternalTrainingView } from "@orvlet/shared/train-and-export";
import { isExternalTrainingPollable, isExternalTrainingTerminal } from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";

const STATE_LABELS: Record<ExternalTrainingJob["state"], string> = {
  submitting: "Submitting",
  "submission-unconfirmed": "Submission unconfirmed",
  queued: "Queued at provider",
  running: "Running at provider",
  cancelling: "Cancelling",
  succeeded: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
};

const ATTENTION_LABELS = {
  "auth-expired": "The provider rejected the saved credential. Save a new one to resume status checks.",
  "poll-failed": "The last status check failed. It will be tried again at the next interval.",
  "credential-missing": "No usable credential is saved for this provider profile.",
} as const;

function usd(value: number): string {
  return `$${value.toFixed(value < 1 ? 4 : 2)}`;
}

/** Explicit admission of a retained LoRA artifact into the adapter Library; the user declares the base model and shape. */
function AdmitArtifactForm({ job, disabled, onAdmit }: { job: ExternalTrainingJob; disabled: boolean; onAdmit: (request: Extract<Parameters<TrainCall>[0], { op: "admitExternalTrainingArtifact" }>) => void }) {
  const [open, setOpen] = useState(false);
  const [adapterId, setAdapterId] = useState("");
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [rank, setRank] = useState("8");
  const [scale, setScale] = useState("20");
  const [layers, setLayers] = useState("-1");
  const [approve, setApprove] = useState(false);
  const valid =
    approve && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(adapterId) && /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,79}$/u.test(name) && base.trim().length > 0 &&
    Number.isInteger(Number(rank)) && Number(rank) >= 1 && Number(scale) > 0 && Number.isInteger(Number(layers)) && Number(layers) !== 0;
  if (!open) return <Button size="sm" variant="outline" disabled={disabled} onClick={() => setOpen(true)}>Add to adapter Library…</Button>;
  return (
    <div className="w-full space-y-2 rounded-md border border-border p-2" data-testid="admit-artifact">
      <p className="text-ui-xs text-foreground-subtle">
        The provider sent weights only. Declare the base model and LoRA shape they were trained with; Orvlet checks the file against the rank and copies it into the Library. The engine verifies it against the base model when you load it.
      </p>
      <div className="grid gap-2 md:grid-cols-3">
        <Input aria-label="Adapter ID" placeholder="adapter-id (lowercase, digits, -)" value={adapterId} onChange={(event) => setAdapterId(event.target.value)} />
        <Input aria-label="Adapter name" placeholder="Name" value={name} onChange={(event) => setName(event.target.value)} />
        <Input aria-label="Base model catalog ID" placeholder="Base model catalog ID" value={base} onChange={(event) => setBase(event.target.value)} />
        <Input aria-label="LoRA rank" inputMode="numeric" placeholder="Rank" value={rank} onChange={(event) => setRank(event.target.value)} />
        <Input aria-label="LoRA scale" inputMode="decimal" placeholder="Scale" value={scale} onChange={(event) => setScale(event.target.value)} />
        <Input aria-label="Layers (-1 for all)" inputMode="numeric" placeholder="Layers (-1 = all)" value={layers} onChange={(event) => setLayers(event.target.value)} />
      </div>
      <label className="flex items-center gap-2 text-ui-xs">
        <input type="checkbox" checked={approve} onChange={(event) => setApprove(event.target.checked)} />
        Copy this validated file into my adapter Library
      </label>
      <Button size="sm" disabled={disabled || !valid} onClick={() => onAdmit({ op: "admitExternalTrainingArtifact", jobId: job.id, adapterId, name, baseModel: base.trim(), rank: Number(rank), scale: Number(scale), numLayers: Number(layers), approveAdmission: true })}>
        Admit to Library
      </Button>
    </div>
  );
}

export function TrainExternalJobsRow1562({ call, disabled }: { call: TrainCall; disabled: boolean }) {
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const [view, setView] = useState<ExternalTrainingView>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [label, setLabel] = useState("");
  const [baseURL, setBaseURL] = useState("");
  const [price, setPrice] = useState("");
  const [exportPath, setExportPath] = useState("");
  const [profileId, setProfileId] = useState("");
  const [secret, setSecret] = useState("");
  const [review, setReview] = useState<ExternalTrainingReview>();
  const [confirmHost, setConfirmHost] = useState("");
  const [approve, setApprove] = useState(false);
  const [baseModel, setBaseModel] = useState("");
  const [epochs, setEpochs] = useState("1");
  const [budget, setBudget] = useState("");
  const viewRequest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++viewRequest.current;
    const result = await call({ op: "listExternalTraining" });
    if (request === viewRequest.current && result.externalTraining) setView(result.externalTraining);
  }, [call]);

  useEffect(() => {
    void refresh().catch((loadError: unknown) => setError(loadError instanceof Error ? loadError.message : String(loadError)));
  }, [refresh]);

  const anyActive = view?.jobs.some((job) => isExternalTrainingPollable(job.state)) ?? false;
  useEffect(() => {
    if (!anyActive) return undefined;
    const timer = setInterval(() => void refresh().catch(() => undefined), 5_000);
    return () => clearInterval(timer);
  }, [anyActive, refresh]);

  const run = async (name: string, work: () => Promise<void>) => {
    setBusy(name);
    setError(undefined);
    setNotice(undefined);
    try {
      await work();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(undefined);
    }
  };
  const send = async (request: Parameters<TrainCall>[0]) => {
    const result = await call(request);
    if (!result.ok) throw new Error(result.error ?? "The request failed.");
    if (result.externalTraining) {
      viewRequest.current += 1;
      setView(result.externalTraining);
    }
    if (result.externalTrainingMessage) setNotice(result.externalTrainingMessage);
    return result;
  };

  const lock = disabled || busy !== undefined;
  const selected = view?.profiles.find((entry) => entry.profile.id === profileId);
  const selectedHasUnfinishedJob = view?.jobs.some((entry) => entry.profileId === profileId && !isExternalTrainingTerminal(entry.state));
  const priceNumber = Number(price);
  const canSaveProfile = label.trim().length > 0 && /^https?:\/\//u.test(baseURL.trim()) && price.trim() !== "" && Number.isFinite(priceNumber) && priceNumber >= 0;

  const saveProfile = () =>
    run("profile", async () => {
      const result = await send({
        op: "saveExternalTrainingProfile",
        profile: {
          label: label.trim(),
          baseURL: baseURL.trim(),
          flavor: "openai-fine-tuning",
          pricePer1MTrainingTokensUSD: priceNumber,
          artifact: exportPath.trim()
            ? { kind: "adapter-download", pathTemplate: exportPath.trim(), maxBytes: 1024 * 1024 * 1024 }
            : { kind: "provider-only" },
        },
      });
      const newest = result.externalTraining?.profiles.at(-1);
      if (newest) setProfileId(newest.profile.id);
      setNotice("Profile saved on this Mac. No request was sent to the provider.");
    });
  const saveSecret = () =>
    run("credential", async () => {
      await send({ op: "saveExternalTrainingCredential", profileId, secret });
      setSecret("");
    });
  const removeProfile = (entry: NonNullable<typeof selected>) =>
    run("remove-profile", async () => {
      const accepted = await confirm({
        title: `Remove ${entry.profile.label}?`,
        description: `Remove the profile for ${entry.host} and its saved credential from this Mac. Job history and downloaded files stay here. The provider keeps its jobs and files.`,
        confirmLabel: "Remove profile",
        confirmVariant: "destructive",
        cancelLabel: "Cancel",
      });
      if (!accepted) return;
      await send({ op: "removeExternalTrainingProfile", id: entry.profile.id });
      setProfileId("");
      setReview(undefined);
      setApprove(false);
      setConfirmHost("");
      setSecret("");
      setNotice("Provider profile removed.");
    });
  const chooseAndReview = () =>
    run("review", async () => {
      const path = await platform.selectFile();
      if (!path) return;
      const result = await send({ op: "reviewExternalTrainingUpload", profileId, datasetPath: path });
      const newest = result.externalTraining?.reviews[0];
      if (!newest) throw new Error("Main returned no upload review.");
      setReview(newest);
      setApprove(false);
      setConfirmHost("");
    });
  const submit = () =>
    run("submit", async () => {
      if (!review) return;
      await send({
        op: "submitExternalTrainingJob",
        reviewId: review.id,
        uploadSHA256: review.sha256,
        confirmHost,
        approveUpload: true,
        baseModel: baseModel.trim(),
        epochs: Number(epochs),
        budgetUSD: Number(budget),
      });
      setReview(undefined);
      setApprove(false);
      setConfirmHost("");
      setNotice("Submitted. The provider now holds the approved file.");
    });
  const job = (op: "refreshExternalTrainingJob" | "cancelExternalTrainingJob" | "reconcileExternalTrainingJob" | "abandonExternalTrainingJob" | "fetchExternalTrainingArtifact", jobId: string) =>
    run(op, async () => { await send({ op, jobId }); });

  const estimate = review && selected
    ? (review.estimatedTokens * Number(epochs || 0) * selected.profile.pricePer1MTrainingTokensUSD) / 1_000_000
    : undefined;
  const budgetNumber = Number(budget);
  const canSubmit = Boolean(
    review && approve && confirmHost.trim().toLowerCase() === review.host.toLowerCase() && baseModel.trim() &&
      Number.isInteger(Number(epochs)) && Number(epochs) >= 1 && Number.isFinite(budgetNumber) && budgetNumber > 0 &&
      estimate !== undefined && estimate <= budgetNumber,
  );

  return (
    <SettingsGroupCard>
      <div className="space-y-4 p-3" data-testid="external-training-jobs">
        <div className="text-ui-sm font-medium">External training jobs</div>
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          Send a reviewed dataset to a provider you configure and track the job. Nothing is uploaded or billed until you press Submit
          after approving the exact file, destination and budget. Local training failures never switch to a provider.
        </p>
        {view && !view.credentialStorageAvailable ? (
          <p className="text-ui-xs text-destructive">OS credential storage is unavailable, so provider credentials cannot be saved.</p>
        ) : null}

        <div className="grid gap-2 md:grid-cols-4">
          <Input aria-label="Provider profile name" placeholder="Profile name" value={label} disabled={lock} onChange={(event) => setLabel(event.target.value)} />
          <Input aria-label="Provider base URL" placeholder="https://api.provider.example/v1" value={baseURL} disabled={lock} onChange={(event) => setBaseURL(event.target.value)} />
          <Input aria-label="Declared price per 1M training tokens (USD)" placeholder="USD per 1M training tokens" inputMode="decimal" value={price} disabled={lock} onChange={(event) => setPrice(event.target.value)} />
          <Input aria-label="Adapter download path (optional)" placeholder="Export path with {jobId} (optional)" value={exportPath} disabled={lock} onChange={(event) => setExportPath(event.target.value)} />
        </div>
        <Button size="sm" variant="outline" disabled={lock || !canSaveProfile} onClick={() => void saveProfile()}>Save provider profile</Button>
        {!view && !error ? <p role="status" className="text-ui-sm text-foreground-subtle">Loading provider profiles…</p> : null}
        {view?.profiles.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No provider profiles saved.</p> : null}

        {view && view.profiles.length > 0 ? (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Provider profile">
              {view.profiles.map((entry) => (
                <Button key={entry.profile.id} size="sm" role="radio" aria-checked={profileId === entry.profile.id} variant={profileId === entry.profile.id ? "secondary" : "outline"} disabled={lock} onClick={() => { setProfileId(entry.profile.id); setReview(undefined); setSecret(""); }}>
                  {entry.profile.label} · {entry.host}{entry.hasCredential ? "" : " · no credential"}
                </Button>
              ))}
            </div>
            {selected ? (
              <div className="flex flex-wrap items-center gap-2">
                <Input aria-label="Provider API key" type="password" autoComplete="off" placeholder="Provider API key (stored with OS credential storage)" className="max-w-sm" value={secret} disabled={lock} onChange={(event) => setSecret(event.target.value)} />
                <Button size="sm" variant="outline" disabled={lock || secret.trim().length < 8} onClick={() => void saveSecret()}>Save credential</Button>
                {selected.hasCredential ? <Button size="sm" variant="outline" disabled={lock} onClick={() => void run("clear", async () => { await send({ op: "clearExternalTrainingCredential", profileId }); })}>Remove credential</Button> : null}
                <Button size="sm" disabled={lock || !selected.hasCredential} data-testid="external-training-review" onClick={() => void chooseAndReview()}>Choose dataset and review upload…</Button>
                <Button size="sm" variant="outline" disabled={lock || selectedHasUnfinishedJob} onClick={() => void removeProfile(selected)}>Remove profile…</Button>
                {selectedHasUnfinishedJob ? <p className="text-ui-sm text-foreground-subtle">Finish or cancel this profile’s jobs before removing it.</p> : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {review && selected ? (
          <div className="space-y-2 rounded border border-border p-3" data-testid="external-training-approval">
            <div className="text-ui-sm font-medium">Review upload</div>
            <p className="text-ui-xs">File <span className="font-mono">{review.fileName}</span> · {review.bytes.toLocaleString("en-US")} bytes · {review.records.toLocaleString("en-US")} records · about {review.estimatedTokens.toLocaleString("en-US")} tokens per epoch (estimate)</p>
            <p className="break-all font-mono text-ui-xs">SHA-256 {review.sha256}</p>
            <p className="text-ui-xs">Destination <span className="font-mono">{review.host}</span>. {review.retention}</p>
            <div className="grid gap-2 md:grid-cols-4">
              <Input aria-label="Provider base model" placeholder="Provider base model" value={baseModel} disabled={lock} onChange={(event) => setBaseModel(event.target.value)} />
              <Input aria-label="Epochs" inputMode="numeric" value={epochs} disabled={lock} onChange={(event) => setEpochs(event.target.value)} />
              <Input aria-label="Budget ceiling (USD)" placeholder="Budget ceiling USD" inputMode="decimal" value={budget} disabled={lock} onChange={(event) => setBudget(event.target.value)} />
              <Input aria-label="Type the destination host to approve" placeholder={review.host} value={confirmHost} disabled={lock} onChange={(event) => setConfirmHost(event.target.value)} />
            </div>
            <label className="flex items-center gap-2 text-ui-xs">
              <input type="checkbox" aria-label="Approve upload" checked={approve} disabled={lock} onChange={(event) => setApprove(event.target.checked)} />
              I approve uploading this exact file to {review.host}.
            </label>
            {estimate !== undefined ? <p className="text-ui-xs text-foreground-subtle">Estimated cost about {usd(estimate)} at your declared price of ${selected.profile.pricePer1MTrainingTokensUSD} per 1M tokens. Orvlet cancels once if provider-reported spend reaches your ceiling. This is an estimate, not a quote.</p> : null}
            <Button size="sm" disabled={lock || !canSubmit} data-testid="external-training-submit" onClick={() => void submit()}>
              {busy === "submit" ? "Submitting…" : "Upload and submit job"}
            </Button>
          </div>
        ) : null}

        {view && view.jobs.length > 0 ? (
          <div className="space-y-2">
            {view.jobs.map((entry) => (
              <article key={entry.id} className="space-y-1 rounded border border-border p-3" data-testid={`external-job-${entry.id}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ui-sm font-medium">{entry.baseModel}</span>
                  <Badge variant={entry.state === "succeeded" ? "secondary" : entry.state === "failed" ? "destructive" : "outline"}>{STATE_LABELS[entry.state]}</Badge>
                  {entry.stopReason ? <Badge variant="outline">{entry.stopReason}</Badge> : null}
                  {isExternalTrainingPollable(entry.state) ? <Loader2Icon className="size-3 animate-spin" aria-hidden /> : null}
                </div>
                <p className="text-ui-xs text-foreground-subtle">{entry.profileLabel} · {entry.host} · {entry.upload.fileName} · {entry.upload.records} records · budget {usd(entry.budgetUSD)} · estimate {usd(entry.estimatedCostUSD)}{entry.costSoFarUSD !== undefined ? ` · reported spend ${usd(entry.costSoFarUSD)}` : ""}</p>
                {entry.providerJobId ? <p className="break-all font-mono text-ui-xs text-foreground-subtle">Provider job {entry.providerJobId}{entry.providerStatus ? ` · ${entry.providerStatus}` : ""}</p> : null}
                {entry.attention ? <p className="text-ui-xs text-destructive">{ATTENTION_LABELS[entry.attention]}</p> : null}
                {entry.error ? <p className="text-ui-xs text-destructive">{entry.error}</p> : null}
                {entry.artifact.kind === "provider-only" ? <p className="text-ui-xs">Result stays hosted at the provider{entry.artifact.modelName ? `: ${entry.artifact.modelName}` : ""}. Orvlet holds no local weights.</p> : null}
                {entry.artifact.kind === "retained" ? <p className="break-all text-ui-xs">Retained locally: <span className="font-mono">{entry.artifact.path}</span> · {entry.artifact.bytes.toLocaleString("en-US")} bytes · {entry.artifact.tensorCount} tensors · SHA-256 <span className="font-mono">{entry.artifact.sha256}</span></p> : null}
                <div className="flex flex-wrap gap-2">
                  {!isExternalTrainingTerminal(entry.state) && entry.providerJobId ? <Button size="sm" variant="outline" disabled={lock} onClick={() => void job("refreshExternalTrainingJob", entry.id)}>Refresh status</Button> : null}
                  {!isExternalTrainingTerminal(entry.state) && entry.providerJobId ? <Button size="sm" variant="outline" disabled={lock || entry.state === "cancelling"} onClick={() => void job("cancelExternalTrainingJob", entry.id)}>Cancel job</Button> : null}
                  {entry.state === "submission-unconfirmed" ? <Button size="sm" variant="outline" disabled={lock} onClick={() => void job("reconcileExternalTrainingJob", entry.id)}>Look for the job at the provider</Button> : null}
                  {entry.state === "submission-unconfirmed" ? <Button size="sm" variant="outline" disabled={lock} onClick={() => void job("abandonExternalTrainingJob", entry.id)}>Abandon this submission</Button> : null}
                  {entry.artifact.kind === "retained" && entry.admittedAdapterId ? <p className="text-ui-xs">In the adapter Library as <span className="font-mono">{entry.admittedAdapterId}</span>.</p> : null}
                  {entry.artifact.kind === "retained" && !entry.admittedAdapterId ? <AdmitArtifactForm job={entry} disabled={lock} onAdmit={(request) => void run("admit", async () => { await send(request); })} /> : null}
                  {entry.state === "succeeded" && entry.artifactPolicy.kind === "adapter-download" && entry.artifact.kind !== "retained" ? <Button size="sm" disabled={lock} onClick={() => void job("fetchExternalTrainingArtifact", entry.id)}>Download and validate artifact</Button> : null}
                </div>
                <details className="text-ui-xs text-foreground-subtle">
                  <summary>History ({entry.events.length})</summary>
                  <ul className="mt-1 space-y-0.5">{entry.events.map((event, index) => <li key={`${event.at}-${index}`}>{new Date(event.at).toLocaleString("en-US")} · {event.message}</li>)}</ul>
                </details>
              </article>
            ))}
          </div>
        ) : null}
        {notice ? <p role="status" className="text-ui-xs text-success">{notice}</p> : null}
        {error ? <p role="alert" className="text-ui-xs text-destructive">{error}</p> : null}
      </div>
    </SettingsGroupCard>
  );
}
