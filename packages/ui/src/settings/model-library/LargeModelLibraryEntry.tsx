// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse: a recognised large build (ledger rows 2300 and 2301;
 * specs/large-models-model-library-rows-2300-2301.md). It is listed without a search, shows its
 * licence and this Mac's fit verdict, and offers no download: Orvlet has no qualified route for it.
 */
import { recognisedLargeModelFit, type RecognisedLargeModel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { LargeModelVerdict } from "./LargeModelVerdict.js";
import { formatBytes, licenseLabel, licenseTone } from "./modelLibraryShared.js";

export function LargeModelLibraryEntry({
  entry,
  memoryTotalBytes,
  freeDiskBytes,
}: {
  entry: RecognisedLargeModel;
  memoryTotalBytes: number | undefined;
  /** Free bytes on the volume that holds the models folder, for the row 2301 verdict. */
  freeDiskBytes?: number;
}) {
  const estimate = recognisedLargeModelFit(entry, { totalMemoryBytes: memoryTotalBytes, freeDiskBytes });
  const memoryLabel =
    memoryTotalBytes !== undefined ? `${Math.round(memoryTotalBytes / 1024 ** 3)} GB` : undefined;
  return (
    <SettingsGroupCard>
      <div
        className="space-y-2 px-4 py-3"
        data-testid="large-model-entry"
        data-model={entry.id}
        data-verdict={estimate.verdict}
      >
        <div className="space-y-1.5">
          <div className="text-ui-base font-medium text-foreground">
            {entry.name} ({formatParameters(entry.totalParameters)} total, {formatParameters(entry.activeParameters)} active)
          </div>
          <p className="text-ui-sm text-foreground-subtle">{entry.summary}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" title={entry.license.summary}>
              <StatusDot tone={licenseTone(entry.license)} />
              {licenseLabel(entry.license)}
            </Badge>
            <Badge variant="outline">
              About {formatBytes(entry.totalBytes)} ({entry.quantization} {entry.format})
            </Badge>
            <Badge variant="outline">
              {formatParameters(entry.totalParameters)}/{formatParameters(entry.activeParameters)} mixture of experts
            </Badge>
            <Badge variant="secondary">Recognised build, not offered for download</Badge>
          </div>
        </div>
        <p className="text-ui-sm text-foreground-subtle" data-testid="large-model-license">
          {entry.license.name}: {entry.license.summary}
        </p>
        <LargeModelVerdict estimate={estimate} machineLabel={memoryLabel} />
        {estimate.verdict === "cannot-run" && entry.activeParameters < entry.totalParameters ? (
          <p className="text-ui-sm text-foreground-subtle">
            Orvlet&apos;s SSD expert paging is qualified only for Naive-N0.5 JANGH packs, and this{" "}
            {entry.quantization} {entry.format} build is not one, so no paging route can run it here.
          </p>
        ) : null}
        {entry.reportedSpeed ? (
          <p className="text-ui-sm text-foreground-subtle">
            Reported speed elsewhere: about {entry.reportedSpeed.tokensPerSecond} tokens/s on{" "}
            {entry.reportedSpeed.machine} ({entry.reportedSpeed.note}).
          </p>
        ) : null}
        <p className="text-ui-sm text-foreground-subtle">
          Size: {entry.sizeReported ? "reported, not read from files on this Mac" : "read from its files"}.{" "}
          {entry.sizeSource} This card is the licence notice and fit verdict; it does not start a download or a request.
        </p>
      </div>
    </SettingsGroupCard>
  );
}

/** 816000000000 → "816B"; 42000000000 → "42B". */
function formatParameters(count: number): string {
  if (count >= 1_000_000_000) {
    const billions = count / 1_000_000_000;
    return `${Number.isInteger(billions) ? billions : billions.toFixed(1)}B`;
  }
  return `${Math.round(count / 1_000_000)}M`;
}
