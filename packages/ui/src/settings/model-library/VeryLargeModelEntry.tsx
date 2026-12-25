// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Model library → Browse: a very large open model (ledger row 2986; specs/large-models-model-library-rows-2300-2301.md,
 * "Row 2986"). The facts are constants read from public file listings; the verdict is computed from this Mac's memory and
 * free disk. The card names the largest variant that fits and offers no download and sends no request.
 */
import { planVeryLargeModel, UNLISTED_LARGE_MODELS, VERY_LARGE_OPEN_MODELS, type VeryLargeOpenModel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";
import { formatBytes, licenseLabel, licenseTone } from "./modelLibraryShared.js";

function parameters(count: number): string {
  if (count >= 1_000_000_000) {
    const billions = count / 1_000_000_000;
    return `${Number.isInteger(billions) ? billions : billions.toFixed(1)}B`;
  }
  return `${Math.round(count / 1_000_000)}M`;
}

export function VeryLargeModelEntry({
  entry,
  memoryTotalBytes,
  freeDiskBytes,
}: {
  entry: VeryLargeOpenModel;
  memoryTotalBytes: number | undefined;
  freeDiskBytes?: number;
}) {
  const result = planVeryLargeModel(entry, { totalMemoryBytes: memoryTotalBytes, freeDiskBytes });
  const { plan, largestFitting, smallest } = result;
  const memoryLabel = memoryTotalBytes !== undefined ? `${Math.round(memoryTotalBytes / 1024 ** 3)} GB` : undefined;
  const headline =
    memoryTotalBytes === undefined
      ? "Fit unknown: this Mac's memory could not be read."
      : plan.residency === "resident"
        ? `Fits fully in memory on this Mac (${memoryLabel}) as ${largestFitting!.quantization}.`
        : plan.residency === "cannot-run" && largestFitting
          ? `Largest variant that fits memory is ${largestFitting.quantization}, but it cannot be downloaded to this Mac.`
          : `Cannot run on this Mac${memoryLabel ? ` (${memoryLabel})` : ""}.`;
  const dense = entry.mixtureOfExperts ? `${parameters(entry.totalParameters)} total, ${parameters(entry.activeParameters)} active` : `${parameters(entry.totalParameters)}, dense`;
  return (
    <SettingsGroupCard>
      <div
        className="space-y-2 px-4 py-3"
        data-testid="very-large-model-entry"
        data-model={entry.id}
        data-verdict={memoryTotalBytes === undefined ? "unknown" : plan.residency}
        data-variant={largestFitting?.quantization ?? ""}
      >
        <div className="space-y-1.5">
          <div className="text-ui-base font-medium text-foreground">
            {entry.name} ({dense})
          </div>
          <p className="text-ui-sm text-foreground-subtle">{entry.summary}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" title={entry.license.summary}>
              <StatusDot tone={licenseTone(entry.license)} />
              {licenseLabel(entry.license)}
            </Badge>
            <Badge variant="outline">{entry.variants.length} variants listed</Badge>
            <Badge variant="secondary">Recognised build, not offered for download</Badge>
          </div>
        </div>
        <div role="note" className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="very-large-model-verdict">
          <p className="flex items-center gap-2 font-medium text-foreground">
            <StatusDot tone={plan.residency === "resident" ? "green" : plan.residency === "unknown" ? "subtle" : "red"} />
            {headline}
          </p>
          {largestFitting ? (
            <p data-testid="very-large-model-variant">
              Largest variant that fits: {largestFitting.quantization} {largestFitting.format}, {formatBytes(largestFitting.totalBytes)} from {largestFitting.repository}.
            </p>
          ) : memoryTotalBytes !== undefined ? (
            <p data-testid="very-large-model-smallest">
              No variant fits in memory. The smallest listed is {smallest.quantization} {smallest.format}, {formatBytes(smallest.totalBytes)} from {smallest.repository}.
              Orvlet does not promise to stream its routed experts from the SSD: no variant&apos;s file headers have been read.
            </p>
          ) : null}
          {plan.lines.map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
        <p className="text-ui-sm text-foreground-subtle">
          {entry.license.name}: {entry.license.summary} Sizes are file listings read from the Hub on 2026-11-01, not from files on this Mac; this card does
          not start a download or a request, and loading and output parity were not tested.
        </p>
      </div>
    </SettingsGroupCard>
  );
}

/** Every very large open model the library recognises, plus the notes for listed names with no repository on the Hub. */
export function VeryLargeModelEntries({ memoryTotalBytes, freeDiskBytes }: { memoryTotalBytes: number | undefined; freeDiskBytes: number | undefined }) {
  return (
    <>
      {VERY_LARGE_OPEN_MODELS.map((entry) => (
        <VeryLargeModelEntry key={entry.id} entry={entry} memoryTotalBytes={memoryTotalBytes} freeDiskBytes={freeDiskBytes} />
      ))}
      {UNLISTED_LARGE_MODELS.map((note) => (
        <p key={note.name} className="px-1 text-ui-sm text-foreground-subtle" data-testid="large-model-unlisted" data-model={note.name}>
          {note.name}: {note.note}
        </p>
      ))}
    </>
  );
}
