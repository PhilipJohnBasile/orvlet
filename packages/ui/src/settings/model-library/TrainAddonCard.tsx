/**
 * Train → Python add-on (specs/train-and-export.md, "Python add-on"): choose an interpreter that has
 * mlx-lm, or create Orvlet's own pinned environment after reviewing every package and its size.
 */
import { useState } from "react";
import { AlertTriangleIcon, CheckCircle2Icon, ChevronDownIcon, ChevronRightIcon, Loader2Icon, XCircleIcon } from "lucide-react";
import {
  addonInstalledBytes,
  addonPackages,
  AUDIO_TRAINING_ADDON_PACKAGES,
  GGUF_CONVERSION_ADDON_PACKAGES,
  MANAGED_ENVIRONMENT_MINIMUM_PYTHON,
  type PythonAssessment,
  type PythonCandidate,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Switch } from "@/components/ui/switch.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { formatBytes } from "./modelLibraryShared.js";
import type { TrainCall } from "./trainCall.js";

function Capability({ ok, label, reason }: { ok: boolean; label: string; reason?: string | undefined }) {
  return (
    <div className="flex items-start gap-2 text-ui-sm">
      {ok ? (
        <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-[var(--color-success)]" aria-hidden="true" />
      ) : (
        <XCircleIcon className="mt-0.5 size-3.5 shrink-0 text-foreground-subtlest" aria-hidden="true" />
      )}
      <span className={ok ? "text-foreground" : "text-foreground-subtle"}>
        {label}
        {!ok && reason ? ` — ${reason}` : ""}
      </span>
    </div>
  );
}

function PythonCapabilities({ assessment }: { assessment: PythonAssessment }) {
  return (
    <>
      <Capability ok={assessment.training.ok} label="Scratch pretraining, fine-tuning, and fusing (mlx-lm)" reason={assessment.training.reason} />
      <Capability ok={assessment.ggufConversion.ok} label="GGUF conversion (PyTorch and llama.cpp's converter)" reason={assessment.ggufConversion.reason} />
      {assessment.coremlPalettization ? (
        <Capability ok={assessment.coremlPalettization.ok} label="Core ML palettization of sentence encoders (coremltools and PyTorch)" reason={assessment.coremlPalettization.reason} />
      ) : null}
      {assessment.audioTraining ? (
        <Capability ok={assessment.audioTraining.ok} label="Speech adapter training (mlx-audio)" reason={assessment.audioTraining.reason} />
      ) : null}
    </>
  );
}

export function TrainAddonCard({ state, call }: { state: TrainingStateView; call: TrainCall }) {
  const platform = usePlatform();
  const confirm = useConfirmDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<readonly PythonCandidate[] | null>(null);
  const [includeGguf, setIncludeGguf] = useState(false);
  const [includeAudio, setIncludeAudio] = useState(false);
  const [showPackages, setShowPackages] = useState(false);
  const [probe, setProbe] = useState<{ path: string; assessment: PythonAssessment }>();
  const addon = state.addon;
  const assessment = addon.assessment;
  const packages = addonPackages(includeGguf, includeAudio);
  const total = addonInstalledBytes(packages);

  const run = async (label: string, work: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await work();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(null);
    }
  };
  const choose = () =>
    run("choose", async () => {
      const path = await platform.selectFile();
      if (path) await call({ op: "usePython", path });
    });
  const check = () =>
    run("check", async () => {
      const path = await platform.selectFile();
      if (!path) return;
      setProbe(undefined);
      const result = await call({ op: "probePython", path });
      if (!result.ok || !result.assessment) throw new Error(result.error ?? "Could not check this Python interpreter.");
      setProbe({ path, assessment: result.assessment });
    });
  const create = (basePython: string) =>
    run("create", async () => {
      const accepted = await confirm({
        title: "Create Orvlet's Python environment?",
        description: `Orvlet creates ${addon.managedPath} with ${basePython} and installs ${packages.length} pinned packages (about ${formatBytes(total)} installed) from the Python Package Index, using your pip and proxy settings. Nothing else is changed.`,
        confirmLabel: "Create and install",
        cancelLabel: "Cancel",
      });
      if (accepted) {
        await call({
          op: "createEnvironment",
          basePython,
          includeGgufConversion: includeGguf,
          includeAudioTraining: includeAudio,
        });
      }
    });

  return (
    <SettingsGroupCard>
      <div className="space-y-3 py-3" data-testid="train-addon">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 text-ui-base font-medium text-foreground">
              {assessment?.training.ok ? (
                <CheckCircle2Icon className="size-3.5 shrink-0 text-[var(--color-success)]" aria-hidden="true" />
              ) : (
                <AlertTriangleIcon className="size-3.5 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
              )}
              <span>Python training add-on</span>
            </div>
            {addon.python ? (
              <div className="break-all font-mono text-ui-xs text-foreground-subtle" data-testid="train-addon-python">
                {addon.python}
                {assessment ? ` · Python ${assessment.python}` : ""}
                {assessment?.packages["mlx-lm"] ? ` · mlx-lm ${assessment.packages["mlx-lm"]}` : ""}
                {addon.managed ? " · Orvlet's environment" : ""}
                {addon.provenance ? ` · SHA-256 ${addon.provenance.sha256.slice(0, 12)}` : ""}
              </div>
            ) : (
              <p className="text-ui-sm text-foreground-subtle">
                Not set up. Choose an existing Python with mlx-lm, or create Orvlet&apos;s isolated environment ({packages.length} pinned packages, ~{formatBytes(total)}).
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {busy ? <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" /> : null}
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-addon-choose" onClick={() => void choose()}>
              Choose Python…
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} onClick={() => void check()}>
              {busy === "check" ? "Checking Python…" : "Check Python compatibility…"}
            </Button>
            {addon.python ? (
              <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run("forget", () => call({ op: "forgetPython" }))}>
                Forget
              </Button>
            ) : null}
          </div>
        </div>

        {addon.problem ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {addon.problem}
          </p>
        ) : null}

        {assessment ? (
          <div className="space-y-1" data-testid="train-addon-capabilities">
            <PythonCapabilities assessment={assessment} />
            <Capability ok={state.engineAvailable} label="Trying adapters and quantizing GGUF (Orvlet Engine, no Python)" reason="this build has no Orvlet Engine" />
          </div>
        ) : null}
        {probe ? (
          <section className="space-y-1 rounded-md border border-[var(--color-card-border)] p-3" aria-label="Python compatibility result">
            <h3 className="text-ui-base font-medium">Checked Python {probe.assessment.python}</h3>
            <p className="break-all font-mono text-ui-sm text-foreground-subtle">{probe.path}</p>
            <PythonCapabilities assessment={probe.assessment} />
            <Button type="button" size="sm" variant="ghost" onClick={() => setProbe(undefined)}>Dismiss</Button>
          </section>
        ) : null}

        {!assessment?.training.ok || (addon.managed && assessment.audioTraining && !assessment.audioTraining.ok) ? (
          <div className="space-y-2.5 border-t border-border pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-ui-base font-medium text-foreground">Create Orvlet&apos;s isolated environment</h3>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy !== null}
                onClick={() => void run("find", async () => setCandidates((await call({ op: "findPythons" })).candidates ?? []))}
              >
                Find Python on this Mac
              </Button>
            </div>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              Requires Python {MANAGED_ENVIRONMENT_MINIMUM_PYTHON}+. Installs only the pinned packages below; this is the only step that uses the network.
            </p>
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
                <Switch checked={includeGguf} aria-label="Include GGUF conversion" onCheckedChange={setIncludeGguf} />
                GGUF conversion (+{formatBytes(addonInstalledBytes(GGUF_CONVERSION_ADDON_PACKAGES))})
              </label>
              <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
                <Switch checked={includeAudio} aria-label="Include speech training" onCheckedChange={setIncludeAudio} />
                Speech training (+{formatBytes(addonInstalledBytes(AUDIO_TRAINING_ADDON_PACKAGES))})
              </label>
            </div>

            <button
              type="button"
              className="inline-flex items-center gap-1 rounded-md text-ui-sm text-foreground-subtle transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setShowPackages((value) => !value)}
            >
              {showPackages ? <ChevronDownIcon className="size-3.5" aria-hidden="true" /> : <ChevronRightIcon className="size-3.5" aria-hidden="true" />}
              {showPackages ? "Hide" : "Show"} {packages.length} pinned packages (~{formatBytes(total)}) &amp; install path
            </button>

            {showPackages ? (
              <div className="space-y-2 rounded-lg border border-border bg-surface p-3">
                <div className="break-all font-mono text-ui-xs text-foreground-subtle">
                  Target: {addon.managedPath}
                </div>
                <ul className="grid max-h-52 grid-cols-1 gap-x-6 overflow-auto font-mono text-ui-xs text-foreground-subtle sm:grid-cols-2" data-testid="train-addon-packages">
                  {packages.map((item) => (
                    <li key={item.name} className="flex justify-between gap-2">
                      <span>
                        {item.name}=={item.version}
                      </span>
                      <span>{formatBytes(item.installedBytes)}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {candidates?.length === 0 ? (
              <span className="text-ui-sm text-foreground-subtle">No Python 3 found in the usual places.</span>
            ) : null}
            {candidates && candidates.length > 0 ? (
              <ul className="space-y-1">
                {candidates.map((candidate) => (
                  <li key={candidate.path} className="flex flex-wrap items-center gap-2 text-ui-sm">
                    <span className="font-mono text-ui-xs">{candidate.path}</span>
                    <span className="text-foreground-subtle">{candidate.version ? `Python ${candidate.version}` : candidate.problem}</span>
                    {candidate.version ? (
                      <Button type="button" size="sm" variant="ghost" disabled={busy !== null} onClick={() => void create(candidate.path)}>
                        Create from this Python
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
