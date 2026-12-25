// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { describeTuningHistoryEntry, type OrvletEngineTuningHistoryEntry } from "@orvlet/shared/orvlet-engine-tuning";

const VERDICT_LABEL: Record<OrvletEngineTuningHistoryEntry["verdict"], string> = {
  adopted: "Adopted",
  rejected: "Rejected",
  rolledBack: "Rolled back",
};

/** Row 2763: newest first; every entry names the setting, the verdict, the measured gain and the reason. */
export function TuningHistoryList(props: { history: readonly OrvletEngineTuningHistoryEntry[] }) {
  if (props.history.length === 0) return null;
  const entries = [...props.history].reverse();
  return (
    <div className="space-y-1 text-ui-sm" data-testid="orvlet-engine-tuning-history">
      <p className="font-medium text-foreground">Tuning history</p>
      <ul className="space-y-1 text-foreground-subtle">
        {entries.map((entry) => (
          <li key={entry.id} data-testid={`orvlet-engine-tuning-history-${entry.verdict}`}>
            <span className="text-foreground">{VERDICT_LABEL[entry.verdict]}</span>
            {`: ${describeTuningHistoryEntry(entry)}`}
            {entry.gainPercent == null ? "" : `, ${entry.gainPercent >= 0 ? "+" : ""}${entry.gainPercent}% speed (noise ${entry.noisePercent}%)`}
            {`. ${entry.reason} (${entry.at.slice(0, 10)})`}
          </li>
        ))}
      </ul>
    </div>
  );
}
