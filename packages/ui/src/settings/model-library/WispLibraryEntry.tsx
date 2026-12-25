// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  WISP2_DOWNLOAD_BYTES,
  WISP2_PINNED_REVISION,
  WISP2_RECOMMENDED_FREE_DISK_BYTES,
  evaluateWispGate,
  type OrvletEngineDownload,
  type OrvletEngineModel,
} from "@orvlet/shared";
import { useServices } from "@/hooks/useServices.js";
import { Badge } from "@/components/ui/badge.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { MachineHardwareFacts } from "./compatibilityRankingShared.js";
import { formatBytes } from "./modelLibraryShared.js";
import { WispModelAction, installedWisp2Model, isWispDownloadPending } from "./WispModelAction.js";

export function WispLibraryEntry({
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
  const gate = evaluateWispGate({ memoryTotalBytes, platform: hardware?.platform, architecture: hardware?.architecture });
  const installed = installedWisp2Model(models);

  return (
    <SettingsGroupCard>
      <div className="space-y-2 py-3" data-testid="wisp-library-entry" data-gate={gate.state}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="text-ui-base font-medium text-foreground">Wisp-2 0.8B (8-bit, Apple Silicon)</div>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              Local fill-in-the-middle autocomplete for the file editor. The model author reports
              about 27 ms median warm keystroke latency on M5 Max.
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="outline">Apache-2.0</Badge>
              <Badge variant="outline">{Math.round(WISP2_DOWNLOAD_BYTES / 1024 ** 2)} MiB download</Badge>
              <Badge variant="outline">About {formatBytes(WISP2_RECOMMENDED_FREE_DISK_BYTES)} free disk advised</Badge>
              <Badge variant="outline">8 GB unified memory or more</Badge>
              <Badge variant="outline" title={WISP2_PINNED_REVISION}>
                Pinned revision {WISP2_PINNED_REVISION.slice(0, 8)}
              </Badge>
              {installed ? <Badge variant="default">On this Mac</Badge> : null}
            </div>
          </div>
          <WispModelAction
            service={providerSettingsService}
            installed={installed}
            gate={gate}
            downloading={downloads.some(isWispDownloadPending)}
            useLabel="Use for editor completions"
            onDownloadStarted={onDownloadStarted}
          />
        </div>
        {gate.state !== "available" ? <p className="text-ui-sm text-foreground-subtle">{gate.reason}</p> : null}
      </div>
    </SettingsGroupCard>
  );
}
