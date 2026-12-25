// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * The fits-this-Mac verdict for a large build (ledger row 2301;
 * specs/large-models-model-library-rows-2300-2301.md): fully in memory, only with SSD expert
 * paging, not at all, or unknown. Pure presentation of `estimateLargeModelFit`.
 */
import type { LargeModelFitEstimate, LargeModelFitVerdict } from "@orvlet/shared";
import { StatusDot, type StatusDotTone } from "@/settings/StatusDot.js";

const TONES: Record<LargeModelFitVerdict, StatusDotTone> = {
  "in-memory": "green",
  "ssd-paging": "amber",
  "cannot-run": "red",
  unknown: "subtle",
};

export function LargeModelVerdict({
  estimate,
  machineLabel,
}: {
  estimate: LargeModelFitEstimate;
  /** This Mac's memory tier, for "Cannot run on this Mac (128 GB)". */
  machineLabel?: string;
}) {
  const label =
    estimate.verdict === "in-memory"
      ? `Fits fully in memory${machineLabel ? ` on this Mac (${machineLabel})` : ""}`
      : estimate.verdict === "cannot-run"
        ? `Cannot run on this Mac${machineLabel ? ` (${machineLabel})` : ""}`
        : estimate.verdict === "ssd-paging"
          ? "Runs only with SSD expert paging"
          : "Fit unknown";
  return (
    <div
      role="note"
      className="space-y-1 text-ui-sm text-foreground-subtle"
      data-testid="large-model-verdict"
      data-verdict={estimate.verdict}
    >
      <p className="flex items-center gap-2 font-medium text-foreground">
        <StatusDot tone={TONES[estimate.verdict]} />
        {label}.
      </p>
      <p>{estimate.explanation}</p>
      {estimate.reasons.map((reason) => (
        <p key={reason}>{reason}</p>
      ))}
      {estimate.speed ? <p>{estimate.speed}</p> : null}
      {estimate.reported ? (
        <p>The sizes are reported by its publisher or the owner&apos;s watch, not read from files on this Mac.</p>
      ) : null}
    </div>
  );
}
