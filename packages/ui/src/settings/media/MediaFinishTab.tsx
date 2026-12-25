/**
 * Settings → Media → Finish (specs/media-finishing.md, "Settings → Media → Finish"): one finishing job
 * on a project file through the chosen route, its validated result, and the folder's history with
 * Verify. The Local Host runs the job; this tab polls its status while it runs.
 */
import { useCallback, useEffect, useState } from "react";
import type { FinishingHistoryEntry, FinishingJobView, FinishingOperationInput, FinishingRouteView, IMediaFinishingService } from "@orvlet/services";
import type { MediaWorkspaceRef } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { mediaErrorText } from "./MediaCreateTab.js";

const POLL_MS = 1_000;
type LocalOperation = "spatial-upscale" | "denoise" | "sharpen" | "color" | "frame-interpolate" | "audio-finish";
const LOCAL_OPERATIONS: { value: LocalOperation; label: string }[] = [
  { value: "spatial-upscale", label: "Upscale (filter)" },
  { value: "denoise", label: "Denoise" },
  { value: "sharpen", label: "Sharpen" },
  { value: "color", label: "Color" },
  { value: "frame-interpolate", label: "Frame interpolation" },
  { value: "audio-finish", label: "Audio loudness" },
];

function folderOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index);
}

export function MediaFinishTab({ service, workspace }: { service: IMediaFinishingService; workspace: MediaWorkspaceRef }) {
  const [routes, setRoutes] = useState<FinishingRouteView[] | null>(null);
  const [routeId, setRouteId] = useState("");
  const [source, setSource] = useState("");
  const [operation, setOperation] = useState<LocalOperation>("spatial-upscale");
  const [factor, setFactor] = useState("2");
  const [fps, setFps] = useState("30");
  const [strength, setStrength] = useState("medium");
  const [scale, setScale] = useState("4");
  const [job, setJob] = useState<FinishingJobView | null>(null);
  const [history, setHistory] = useState<FinishingHistoryEntry[]>([]);
  const [verified, setVerified] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    service.listRoutes({ workspace }).then(
      (next) => live && setRoutes(next),
      (loadError: unknown) => live && (setError(mediaErrorText(loadError)), setRoutes([])),
    );
    return () => {
      live = false;
    };
  }, [service, workspace]);

  const loadHistory = useCallback(
    async (path: string) => {
      try {
        setHistory(await service.history({ workspace, folder: folderOf(path) }));
      } catch {
        setHistory([]);
      }
    },
    [service, workspace],
  );

  const running = job?.state === "running";
  useEffect(() => {
    if (!running || !job) return;
    const timer = setInterval(() => {
      service.status({ workspace, jobId: job.jobId }).then((next) => {
        if (!next) return;
        setJob(next);
        if (next.state !== "running") void loadHistory(next.sourcePath);
      }, (pollError: unknown) => setError(mediaErrorText(pollError)));
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, job, service, workspace, loadHistory]);

  const route = routes?.find((entry) => entry.id === routeId);
  const operations = (): FinishingOperationInput[] => {
    if (route?.kind === "model") return [{ kind: "learned-upscale", scale: Number(scale) as 2 | 3 | 4 }];
    switch (operation) {
      case "spatial-upscale":
        return [{ kind: "spatial-upscale", factor: Number(factor) }];
      case "denoise":
        return [{ kind: "denoise", strength: strength as "light" | "medium" | "strong" }];
      case "sharpen":
        return [{ kind: "sharpen", amount: 0.5 }];
      case "color":
        return [{ kind: "color", contrast: 1.1, saturation: 1.1 }];
      case "frame-interpolate":
        return [{ kind: "frame-interpolate", fps: Number(fps), mode: "motion" }];
      case "audio-finish":
        return [{ kind: "audio-finish" }];
    }
  };

  const start = async () => {
    setError(null);
    try {
      const started = await service.start({ workspace, sourcePath: source.trim(), operations: operations(), routeId });
      setJob(started);
      void loadHistory(source.trim());
    } catch (startError) {
      setError(mediaErrorText(startError));
    }
  };

  return (
    <div className="space-y-4" data-testid="media-finish">
      <SettingsGroupCard>
        <SettingsRow
          label="Route"
          description={route?.kind === "model" && route.model ? `${route.model.id} · ${route.model.license} · weights ${route.model.weightsSha256.slice(0, 12)}` : "FFmpeg filters run on this Mac; a model route runs a learned model you installed."}
          controlLayout="wide"
          control={
            <Select value={routeId} onValueChange={setRouteId}>
              <SelectTrigger aria-label="Finishing route" data-testid="finish-route-select" className="min-w-70">
                <SelectValue placeholder={routes === null ? "Loading routes…" : "Choose a route"} />
              </SelectTrigger>
              <SelectContent>
                {(routes ?? []).map((entry) => (
                  <SelectItem key={entry.id} value={entry.id} disabled={!entry.available}>
                    {entry.label}
                    {entry.available ? "" : ` (unavailable: ${entry.reason ?? "unavailable"})`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SettingsRow
          label="Source file"
          description="An image or video in this project, relative to its folder. It is only read; the export goes next to it."
          controlLayout="stacked"
          control={<Input aria-label="Source file" data-testid="finish-source" value={source} onChange={(event) => setSource(event.target.value)} className="min-w-70" placeholder="clips/source.mp4" />}
        />
        {route ? (
          <SettingsRow
            label="Operation"
            controlLayout="stacked"
            control={
              route.kind === "model" ? (
                <Select value={scale} onValueChange={setScale}>
                  <SelectTrigger aria-label="Scale" data-testid="finish-scale">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(route.scales ?? [4]).map((value) => (
                      <SelectItem key={value} value={String(value)}>{`Learned upscale ×${value}`}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Select value={operation} onValueChange={(value) => setOperation(value as LocalOperation)}>
                    <SelectTrigger aria-label="Operation" data-testid="finish-operation">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {LOCAL_OPERATIONS.map((entry) => (
                        <SelectItem key={entry.value} value={entry.value}>{entry.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {operation === "spatial-upscale" ? <Input aria-label="Factor" value={factor} onChange={(event) => setFactor(event.target.value)} className="w-20" /> : null}
                  {operation === "frame-interpolate" ? <Input aria-label="Target frame rate" value={fps} onChange={(event) => setFps(event.target.value)} className="w-20" /> : null}
                  {operation === "denoise" ? (
                    <Select value={strength} onValueChange={setStrength}>
                      <SelectTrigger aria-label="Denoise strength"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="light">Light</SelectItem>
                        <SelectItem value="medium">Medium</SelectItem>
                        <SelectItem value="strong">Strong</SelectItem>
                      </SelectContent>
                    </Select>
                  ) : null}
                </div>
              )
            }
          />
        ) : null}
        <div className="flex items-center gap-3 border-t border-border px-4 py-3">
          <Button data-testid="finish-run" disabled={!route?.available || !source.trim() || running} onClick={() => void start()}>
            Run
          </Button>
          {running && job ? (
            <Button variant="outline" data-testid="finish-cancel" onClick={() => void service.cancel({ workspace, jobId: job.jobId }).then((next) => next && setJob(next))}>
              Cancel
            </Button>
          ) : null}
          {error ? <span role="alert" className="text-ui-base text-destructive" data-testid="finish-error">{error}</span> : null}
        </div>
      </SettingsGroupCard>

      {job ? (
        <SettingsGroupCard>
          <div className="px-4 py-3" data-testid="finish-job" data-job-state={job.state}>
            <div className="text-ui-base font-medium text-foreground">
              {job.state === "running" ? "Running…" : job.state === "succeeded" ? "Exported" : job.state === "canceled" ? "Canceled" : "Failed"}
            </div>
            {job.state === "succeeded" ? (
              <div className="mt-1 space-y-1 text-ui-sm text-foreground">
                <div className="font-mono text-ui-xs" data-testid="finish-output">{job.outputPath}</div>
                <div>
                  {job.manifest.output.probe.video ? `${job.manifest.output.probe.video.width}×${job.manifest.output.probe.video.height}` : ""}
                  {job.manifest.validation.ssimToSource !== null ? ` · SSIM to source ${job.manifest.validation.ssimToSource.toFixed(3)}` : ""}
                  {` · ${job.manifest.route.kind} route`}
                </div>
                {job.manifest.validation.checks.map((check) => (
                  <div key={check.name} className="text-ui-xs text-foreground-subtle">{check.ok ? "✓" : "✗"} {check.name}: {check.detail}</div>
                ))}
                {job.manifest.validation.warnings.map((warning) => (
                  <div key={warning} className="text-ui-xs text-foreground">{warning}</div>
                ))}
                {job.manifest.generatedDetailStatement ? (
                  <div className="text-ui-xs text-foreground-subtle" data-testid="finish-generated-detail">{job.manifest.generatedDetailStatement}</div>
                ) : null}
              </div>
            ) : job.state !== "running" ? (
              <div className="mt-1 text-ui-sm text-foreground" data-testid="finish-message">{job.message}</div>
            ) : null}
          </div>
        </SettingsGroupCard>
      ) : null}

      {history.length > 0 ? (
        <SettingsGroupCard>
          <div className="px-4 py-3 text-ui-base font-medium text-foreground">History of this folder</div>
          {history.map((entry) => (
            <div key={entry.jobId} className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2" data-testid="finish-history-entry">
              <span className="font-mono text-ui-xs text-foreground">{entry.outputPath}</span>
              <span className="text-ui-xs text-foreground-subtle">{entry.operations.join(", ")}</span>
              <span className="ml-auto flex items-center gap-2">
                {verified[entry.jobId] ? <span className="text-ui-xs text-foreground-subtle" data-testid="finish-verify-status">{verified[entry.jobId]}</span> : null}
                <Button size="sm" variant="outline" data-testid="finish-verify" onClick={() => void service.verify({ workspace, manifestPath: entry.manifestPath }).then((result) => setVerified((current) => ({ ...current, [entry.jobId]: result.status })), (verifyError: unknown) => setError(mediaErrorText(verifyError)))}>
                  Verify
                </Button>
              </span>
            </div>
          ))}
        </SettingsGroupCard>
      ) : null}
    </div>
  );
}
