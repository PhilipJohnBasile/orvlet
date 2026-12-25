/**
 * Settings → Model library → Engine → Metal GPU capture (row 1346;
 * specs/orvlet-engine-power-and-diagnostics.md, "Metal GPU trace capture"). A developer tool, off by
 * default: with Allow GPU capture on, the next engine start allows Metal capture, and Capture next
 * request records exactly one request into a `.gputrace` in the folder the user chose. The trace
 * stays on this Mac; Orvlet never reads or uploads it.
 */
import { useCallback, useState } from "react";
import { FolderOpen, Loader2Icon } from "lucide-react";
import type { OrvletEngineGpuCaptureStatus } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineRequestSummary } from "@orvlet/shared/orvlet-engine-monitor";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { formatBytes } from "./modelLibraryShared.js";

export type GpuCaptureState =
  | { kind: "not-running" }
  | { kind: "unsupported"; reason: "switch-off" | "restart" | "gguf" | "captured" }
  | { kind: "capturing"; requestId: string }
  | { kind: "armed" }
  | { kind: "ready" };

/** What the card can offer now, from the running state, the saved switch and the engine's report. */
export function gpuCaptureState(input: {
  running: boolean;
  settingOn: boolean;
  status: OrvletEngineGpuCaptureStatus | null | undefined;
}): GpuCaptureState {
  if (!input.running) return { kind: "not-running" };
  const status = input.status;
  if (!status?.available) return { kind: "unsupported", reason: input.settingOn ? "restart" : "switch-off" };
  if (status.capturingRequestId) return { kind: "capturing", requestId: status.capturingRequestId };
  if (status.armed) return { kind: "armed" };
  if (status.restartRequired) return { kind: "unsupported", reason: "captured" };
  if (status.modelSupported === false) return { kind: "unsupported", reason: "gguf" };
  return { kind: "ready" };
}

export function gpuCaptureStateText(state: GpuCaptureState): string {
  switch (state.kind) {
    case "not-running":
      return "The Orvlet Engine is not running. Capture becomes available when it runs with Allow GPU capture on.";
    case "unsupported":
      return state.reason === "switch-off"
        ? "Capture unsupported: Allow GPU capture is off."
        : state.reason === "restart"
          ? "Capture unsupported by the running engine: it was started without GPU capture, or Metal refused it. Stop and start the Orvlet Engine to apply Allow GPU capture."
          : state.reason === "captured"
            ? "One capture per engine run: this run already started one (kept or cancelled), and Metal can crash on a second capture in the same process. Stop and start the Orvlet Engine to capture again."
            : "Capture unsupported for the loaded model: GPU capture records MLX models only, and a GGUF model is loaded.";
    case "capturing":
      return `Capturing request ${state.requestId.slice(0, 8)}… The trace is written when the request finishes.`;
    case "armed":
      return "Armed: the next request that runs a model will be captured.";
    case "ready":
      return "Ready: capture exactly one request, the next one that runs a model.";
  }
}

function localTime(unixSeconds: number | null | undefined): string | undefined {
  return typeof unixSeconds === "number" ? new Date(unixSeconds * 1000).toLocaleTimeString("en-US") : undefined;
}

/** The last outcome, tied to its row in Recent requests when that row is still listed. */
export function gpuCaptureOutcomeText(
  last: NonNullable<OrvletEngineGpuCaptureStatus["last"]>,
  recent: readonly OrvletEngineRequestSummary[],
): string {
  const request = last.requestId ? recent.find((entry) => entry.id === last.requestId) : undefined;
  const requestText = last.requestId
    ? ` Request ${last.requestId.slice(0, 8)}${
        request
          ? ` (${request.method} ${request.route}, ${request.outcome}${typeof request.outputTokens === "number" ? `, ${request.outputTokens} output tokens` : ""})`
          : ""
      }.`
    : "";
  const finished = localTime(last.finishedAt);
  if (last.path) {
    const size = typeof last.bytes === "number" ? ` (${formatBytes(last.bytes)})` : "";
    return `Last trace${finished ? ` at ${finished}` : ""}: ${last.path}${size}.${requestText}`;
  }
  return `Last capture${finished ? ` at ${finished}` : ""} ended without a trace: ${last.error ?? "unknown error"}${requestText}`;
}

export function EngineGpuCaptureCard({
  state,
  settingOn,
  directory,
  last,
  recent,
  busy,
  error,
  onToggle,
  onChooseFolder,
  onCapture,
  onCancel,
  onReveal,
}: {
  state: GpuCaptureState;
  settingOn: boolean;
  directory: string | undefined;
  last: OrvletEngineGpuCaptureStatus["last"];
  recent: readonly OrvletEngineRequestSummary[];
  busy: boolean;
  error?: string;
  onToggle: (on: boolean) => void | Promise<void>;
  onChooseFolder: () => void;
  onCapture: () => void;
  onCancel: () => void;
  onReveal: (path: string) => void;
}) {
  const canCapture = state.kind === "ready" && Boolean(directory) && !busy;
  const canCancel = (state.kind === "armed" || state.kind === "capturing") && !busy;
  return (
    <SettingsGroupCard>
      <section className="space-y-2 px-4 py-3" data-testid="engine-gpu-capture" aria-labelledby="engine-gpu-capture-title">
        <h3 id="engine-gpu-capture-title" className="text-ui-base font-medium text-foreground">
          Metal GPU capture (developer)
        </h3>
        <SwitchRow
          label="Allow GPU capture"
          description="Starts the Orvlet Engine with Metal's capture switch (MTL_CAPTURE_ENABLED=1). Takes effect the next time the engine starts. Off by default."
          checked={settingOn}
          disabled={busy}
          onChange={onToggle}
          testId="engine-gpu-capture-switch"
        />
        <p className="text-ui-xs text-foreground-subtle" data-testid="engine-gpu-capture-privacy">
          A GPU trace holds copies of the buffers the GPU used, including the model&apos;s weights and the captured
          request&apos;s tokens and activations. It stays in the folder you choose; Orvlet never reads, uploads or
          attaches it. Open it in Xcode to replay the shader timeline and GPU performance counters.
        </p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 break-all text-ui-sm text-foreground-subtle" data-testid="engine-gpu-capture-folder">
            Trace folder: {directory ? <span className="font-mono">{directory}</span> : "not chosen"}
          </p>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onChooseFolder} data-testid="engine-gpu-capture-choose-folder">
            <FolderOpen className="size-4" aria-hidden="true" />
            Choose folder…
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 flex-1 text-ui-sm text-foreground" role="status" data-testid="engine-gpu-capture-status">
            {gpuCaptureStateText(state)}
            {state.kind === "ready" && !directory ? " Choose a trace folder first." : ""}
          </p>
          <div className="flex gap-2">
            {state.kind === "armed" || state.kind === "capturing" ? (
              <Button type="button" size="sm" variant="outline" disabled={!canCancel} onClick={onCancel} data-testid="engine-gpu-capture-cancel">
                Cancel capture
              </Button>
            ) : (
              <Button type="button" size="sm" variant="outline" disabled={!canCapture} onClick={onCapture} data-testid="engine-gpu-capture-arm">
                {busy ? <Loader2Icon className="size-4 animate-spin" aria-hidden="true" /> : null}
                Capture next request
              </Button>
            )}
          </div>
        </div>
        {last ? (
          <div className="flex flex-wrap items-center justify-between gap-2" data-testid="engine-gpu-capture-last">
            <p className={`min-w-0 flex-1 break-all text-ui-xs ${last.path ? "text-foreground-subtle" : "text-destructive"}`}>
              {gpuCaptureOutcomeText(last, recent)}
            </p>
            {last.path ? (
              <Button type="button" size="sm" variant="link" className="h-auto p-0 text-ui-xs" onClick={() => onReveal(last.path!)}
                data-testid="engine-gpu-capture-reveal">
                Reveal in Finder
              </Button>
            ) : null}
          </div>
        ) : null}
        {error ? <p role="alert" className="text-ui-xs text-destructive" data-testid="engine-gpu-capture-error">{error}</p> : null}
      </section>
    </SettingsGroupCard>
  );
}

/** The card with its settings, folder picker and engine requests. */
export function EngineGpuCaptureSection({
  status,
  running,
  recent,
  onReveal,
  onChanged,
}: {
  status: OrvletEngineGpuCaptureStatus | null | undefined;
  running: boolean;
  recent: readonly OrvletEngineRequestSummary[];
  onReveal: (path: string) => void;
  /** Reads the monitor again after an action. */
  onChanged: () => void;
}) {
  const { providerSettingsService } = useServices();
  const platform = usePlatform();
  const { settings, update } = useSettings();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const settingOn = settings?.orvletEngineGpuCapture === true;
  const directory = settings?.orvletEngineGpuCaptureDirectory?.trim() || undefined;
  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      onChanged();
    } catch (cause) {
      logger.warn("[ModelLibrary] GPU capture action failed", cause);
      setError(describe(cause));
    } finally {
      setBusy(false);
    }
  }, [onChanged]);
  return (
    <EngineGpuCaptureCard
      state={gpuCaptureState({ running, settingOn, status })}
      settingOn={settingOn}
      directory={directory}
      last={status?.last}
      recent={recent}
      busy={busy}
      {...(error ? { error } : {})}
      onToggle={(on) => run(() => update({ orvletEngineGpuCapture: on }))}
      onChooseFolder={() => void run(async () => {
        const chosen = await platform.selectDirectory();
        if (chosen) await update({ orvletEngineGpuCaptureDirectory: chosen });
      })}
      onCapture={() => void run(async () => {
        if (!directory) throw new Error("Choose a folder for the GPU trace.");
        await providerSettingsService.armOrvletEngineGpuCapture(directory);
      })}
      onCancel={() => void run(() => providerSettingsService.cancelOrvletEngineGpuCapture())}
      onReveal={onReveal}
    />
  );
}
