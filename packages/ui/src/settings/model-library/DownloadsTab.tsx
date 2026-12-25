/**
 * Model library → Downloads: the Orvlet Engine's downloads with progress, Pause, Resume, Cancel and
 * Remove (specs/orvlet-engine.md, "Model library, Browse and Downloads"). Nothing resumes on its
 * own: after a restart unfinished downloads wait for Resume.
 */
import { useState } from "react";
import { DownloadIcon, FolderOpenIcon, Loader2Icon } from "lucide-react";
import { isOrvletEngineDownloadActive, type OrvletEngineDownload } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Empty } from "@/components/ui/empty.js";
import { ModelBrandTile } from "@/components/ui/ModelMark.js";
import { Progress } from "@/components/ui/progress.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { downloadBulkTargets, type DownloadBulkAction } from "./downloadBulk.js";
import { downloadPercent, downloadPhaseLabel, downloadProgressText, licenseLabel } from "./modelLibraryShared.js";

export function DownloadsTab({
  downloads,
  onChange,
  onRefresh,
  onReveal,
  onBrowse,
}: {
  downloads: readonly OrvletEngineDownload[];
  onChange: (downloads: readonly OrvletEngineDownload[]) => void;
  onRefresh: () => void;
  onReveal: (path: string) => void;
  onBrowse?: () => void;
}) {
  if (downloads.length === 0) {
    return (
      <div data-testid="model-library-downloads-empty">
        <Empty
          icon={<DownloadIcon aria-hidden="true" />}
          title="No downloads yet"
          description="Find a model in Browse and open its details to download it to this Mac."
          action={
            onBrowse ? (
              <Button type="button" size="sm" variant="outline" onClick={onBrowse}>
                Browse models
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }
  return (
    <>
      <BulkBar downloads={downloads} onRefresh={onRefresh} />
      <SettingsGroupCard>
      {downloads.map((download) => (
        <DownloadRow key={download.id} download={download} onChange={onChange} onRefresh={onRefresh} onReveal={onReveal} />
      ))}
      </SettingsGroupCard>
    </>
  );
}

const BULK_LABELS: Record<DownloadBulkAction, string> = { pause: "Pause all", resume: "Resume all", cancel: "Cancel all" };

function BulkBar({ downloads, onRefresh }: { downloads: readonly OrvletEngineDownload[]; onRefresh: () => void }) {
  const { providerSettingsService } = useServices();
  const [busy, setBusy] = useState<DownloadBulkAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: DownloadBulkAction) => {
    setBusy(action);
    setError(null);
    try {
      for (const target of downloadBulkTargets(downloads, action)) {
        await providerSettingsService.controlOrvletEngineDownload(action, target.id);
      }
    } catch (actionError) {
      logger.warn(`[ModelLibrary] bulk download ${action} failed`, actionError);
      setError(describe(actionError));
    } finally {
      setBusy(null);
      onRefresh();
    }
  };
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2" data-testid="model-library-downloads-bulk">
      {(["pause", "resume", "cancel"] as const).map((action) => {
        const count = downloadBulkTargets(downloads, action).length;
        return (
          <Button key={action} type="button" size="sm" variant="outline" disabled={busy !== null || count === 0} data-testid={`model-library-downloads-${action}-all`} onClick={() => void run(action)}>
            {BULK_LABELS[action]}
            {count > 0 ? ` (${count})` : ""}
          </Button>
        );
      })}
      {error ? <span className="text-ui-sm text-destructive">{error}</span> : null}
    </div>
  );
}

function DownloadRow({
  download,
  onChange,
  onRefresh,
  onReveal,
}: {
  download: OrvletEngineDownload;
  onChange: (downloads: readonly OrvletEngineDownload[]) => void;
  onRefresh: () => void;
  onReveal: (path: string) => void;
}) {
  const { providerSettingsService } = useServices();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const active = isOrvletEngineDownloadActive(download);

  const run = async (label: string, operation: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await operation();
    } catch (actionError) {
      logger.warn(`[ModelLibrary] download ${label} failed`, actionError);
      setError(describe(actionError));
    } finally {
      setBusy(null);
      onRefresh();
    }
  };
  const control = (action: "pause" | "resume" | "cancel") =>
    void run(action, () => providerSettingsService.controlOrvletEngineDownload(action, download.id));

  return (
    <div
      className="border-t border-border px-4 py-3 first:border-t-0"
      data-testid="model-library-download-row"
      data-download-id={download.id}
      data-phase={download.phase}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <ModelBrandTile label={download.displayName} size="sm" className="mt-0.5" />
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="truncate font-mono text-ui-sm text-foreground" title={download.displayName}>
              {download.displayName}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={download.phase === "failed" ? "destructive" : "secondary"} data-testid="model-library-download-phase">
                {downloadPhaseLabel(download)}
              </Badge>
              <Badge variant="outline">{download.format === "gguf" ? "GGUF" : "MLX"}</Badge>
              <Badge variant="outline" title={download.license.summary}>
                {licenseLabel(download.license)}
              </Badge>
              <span className="text-ui-sm text-foreground-subtle" data-testid="model-library-download-progress">
                {downloadProgressText(download)}
              </span>
            </div>
            {download.phase !== "completed" && download.phase !== "cancelled" ? (
              <Progress
                value={downloadPercent(download)}
                aria-label={`${download.displayName} progress`}
                className="h-1.5"
              />
            ) : null}
            {download.currentFile && active ? (
              <p className="truncate text-ui-xs text-foreground-subtle">{download.currentFile}</p>
            ) : null}
            {download.note ? <p className="text-ui-xs text-foreground-subtle">{download.note}</p> : null}
            {download.error ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {download.error}
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {busy ? <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" /> : null}
          {active ? (
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="model-library-download-pause" onClick={() => control("pause")}>
              Pause
            </Button>
          ) : null}
          {download.phase === "paused" || download.phase === "failed" || download.phase === "cancelled" ? (
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="model-library-download-resume" onClick={() => control("resume")}>
              {download.phase === "paused" ? "Resume" : "Retry"}
            </Button>
          ) : null}
          {download.phase !== "completed" && download.phase !== "cancelled" ? (
            <Button type="button" size="sm" variant="ghost" disabled={busy !== null} data-testid="model-library-download-cancel" onClick={() => control("cancel")}>
              Cancel
            </Button>
          ) : null}
          {download.phase === "completed" ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label={`Show ${download.displayName} in Finder`}
              onClick={() => onReveal(download.destinationPath)}
            >
              <FolderOpenIcon aria-hidden="true" />
            </Button>
          ) : null}
          {!active ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              data-testid="model-library-download-remove"
              title={download.phase === "completed" ? "Remove from this list (the model stays)" : "Remove from this list and delete the partial files"}
              onClick={() => void run("remove", async () => onChange(await providerSettingsService.removeOrvletEngineDownload(download.id)))}
            >
              Remove
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
