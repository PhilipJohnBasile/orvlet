// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse: the Recursive Flint entry (rows 2039 and 2131, specs/flint-model-library.md).
 * It is listed without a search, applies the hardware gate before offering the download, and only ever
 * downloads the pinned revision. Free disk space is checked by the engine when the download starts.
 */
import { useState } from "react";
import { DownloadIcon, Loader2Icon } from "lucide-react";
import {
  FLINT_DOWNLOAD_BYTES,
  FLINT_PINNED_REVISION,
  FLINT_RECOMMENDED_FREE_DISK_BYTES,
  FLINT_REPOSITORY,
  evaluateFlintGate,
  flintDownloadRequest,
  macMemoryTierGB,
} from "@orvlet/shared";
import type { OrvletEngineDownload, OrvletEngineModel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";
import { formatBytes, libraryHasRepository } from "./modelLibraryShared.js";
import type { MachineHardwareFacts } from "./compatibilityRankingShared.js";

export function FlintLibraryEntry({
  models,
  downloads,
  memoryTotalBytes,
  hardware,
  onDownloadStarted,
}: {
  models: readonly OrvletEngineModel[];
  downloads: readonly OrvletEngineDownload[];
  memoryTotalBytes: number | undefined;
  hardware: MachineHardwareFacts | undefined;
  onDownloadStarted: () => void;
}) {
  const { providerSettingsService } = useServices();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gate = evaluateFlintGate({
    memoryTotalBytes,
    platform: hardware?.platform,
    architecture: hardware?.architecture,
    chipName: hardware?.chipName,
  });
  const onThisMac = libraryHasRepository(models, FLINT_REPOSITORY, "huggingface");
  const downloading = downloads.some(
    (download) =>
      (download.source ?? "huggingface") === "huggingface" &&
      download.repository === FLINT_REPOSITORY &&
      download.phase !== "completed" &&
      download.phase !== "cancelled",
  );
  const tier = macMemoryTierGB(memoryTotalBytes);

  const start = async () => {
    setStarting(true);
    setError(null);
    try {
      await providerSettingsService.startOrvletEngineDownload(flintDownloadRequest());
      onDownloadStarted();
    } catch (startError) {
      logger.warn("[ModelLibrary] Starting the Flint download failed", startError);
      setError(describe(startError));
    } finally {
      setStarting(false);
    }
  };

  return (
    <SettingsGroupCard>
      <div className="space-y-2 py-3" data-testid="flint-library-entry" data-gate={gate.state}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="text-ui-base font-medium text-foreground">Recursive Flint (4-bit, Apple Silicon)</div>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              A 49-layer mixture-of-experts coding and agent model with a 262,144-token window. This is the MLX 4-bit
              build ({FLINT_REPOSITORY} on Hugging Face), downloaded on demand; Orvlet never bundles the weights.
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">Apache-2.0</Badge>
              <Badge variant="outline">{formatBytes(FLINT_DOWNLOAD_BYTES)} download</Badge>
              <Badge variant="outline">About {formatBytes(FLINT_RECOMMENDED_FREE_DISK_BYTES)} free disk advised</Badge>
              <Badge variant="outline">48 GB unified memory or more</Badge>
              <Badge variant="outline" title={FLINT_PINNED_REVISION} data-testid="flint-pinned-revision">
                Pinned revision {FLINT_PINNED_REVISION.slice(0, 8)}
              </Badge>
              {onThisMac ? <Badge variant="default">On this Mac</Badge> : null}
              {downloading ? <Badge variant="secondary">In Downloads</Badge> : null}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={gate.state !== "available" || starting || onThisMac || downloading}
              onClick={() => void start()}
              data-testid="flint-download"
            >
              {starting ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
              Download
            </Button>
          </div>
        </div>
        {gate.notice ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="flint-slower-notice">
            Slower on this Mac: {gate.notice}
          </p>
        ) : null}
        {gate.state === "unavailable" ? (
          <div role="note" className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="flint-unavailable">
            <p className="font-medium text-foreground">
              Flint is unavailable on this Mac{tier !== undefined ? ` (${tier} GB)` : ""}.
            </p>
            {gate.reasons.map((reason) => (
              <p key={reason.check} data-check={reason.check}>
                {reason.message}
              </p>
            ))}
          </div>
        ) : gate.state === "unknown" ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="flint-unknown">
            This Mac&apos;s memory could not be read, so Flint stays unavailable until it can be checked.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive" data-testid="flint-download-error">
            {error}
          </p>
        ) : null}
      </div>
    </SettingsGroupCard>
  );
}
