// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared Council 2.0 advisory Minority Sentinel & RTV bracket provenance indicators.
import { AlertTriangle } from "lucide-react";
import type {
  CouncilBracketRound,
  CouncilMinoritySentinel,
  CouncilSessionConfig,
} from "@orvlet/shared/model-comparisons";
import { Badge } from "@/components/ui/badge.js";

export function MinoritySentinelIndicator({ sentinel }: { sentinel: CouncilMinoritySentinel }) {
  const confidencePct = `${Math.round(sentinel.overrideConfidence * 100)}%`;
  if (sentinel.status === "inspect-minority") {
    return (
      <aside
        data-testid="council-minority-sentinel"
        data-sentinel-status={sentinel.status}
        role="status"
        aria-label="Minority sentinel advisory"
        className="space-y-1.5 rounded-xl border border-warning/75 bg-warning/8 px-3.5 py-2.5 text-ui-sm dark:bg-warning/16"
      >
        <div className="flex flex-wrap items-center gap-2">
          <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
          <span className="font-medium text-foreground">Advisory · Inspect minority</span>
          <Badge variant="outline" className="font-mono tabular-nums">
            Signal {confidencePct}
          </Badge>
          <span className="text-ui-xs text-foreground-subtle">
            Advisory only — does not override the Chair verdict.
          </span>
        </div>
        {sentinel.rationaleFactors.length > 0 ? (
          <ul className="list-disc space-y-0.5 pl-5 text-ui-sm text-foreground">
            {sentinel.rationaleFactors.map((factor, index) => (
              <li key={index} className="break-words">{factor}</li>
            ))}
          </ul>
        ) : null}
      </aside>
    );
  }
  const label = sentinel.status === "aligned" ? "Advisory · Panel aligned" : "Advisory · Majority supported";
  return (
    <div
      data-testid="council-minority-sentinel"
      data-sentinel-status={sentinel.status}
      role="status"
      aria-label="Minority sentinel advisory"
      className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface px-3 py-1.5 text-ui-xs text-foreground-subtle"
      title={sentinel.rationaleFactors.join(" ")}
    >
      <span className="font-medium text-foreground">{label}</span>
      <span aria-hidden="true">·</span>
      <span>Minority override signal <span className="font-mono tabular-nums">{confidencePct}</span> (advisory only)</span>
    </div>
  );
}

function seatLabelForId(seatId: string, config: CouncilSessionConfig, modelLabel: (model: string) => string): string {
  const match = /^seat-(\d+)$/u.exec(seatId);
  if (match) {
    const seat = config.seats[Number(match[1])];
    if (seat) return modelLabel(seat.model);
  }
  return seatId;
}

export function RtvBracketProvenance({
  rounds,
  config,
  modelLabel,
}: {
  rounds: readonly CouncilBracketRound[];
  config: CouncilSessionConfig;
  modelLabel: (model: string) => string;
}) {
  if (rounds.length === 0) return null;
  return (
    <details data-testid="council-rtv-bracket" className="space-y-2 rounded-lg border border-border bg-surface px-3 py-2 text-ui-sm">
      <summary className="cursor-pointer rounded-sm font-medium text-foreground focus-visible:outline-ring">
        RTV tournament bracket ({rounds.length} {rounds.length === 1 ? "round" : "rounds"})
      </summary>
      <div className="space-y-2 pt-1">
        {rounds.map((round) => (
          <div key={round.roundIndex} className="space-y-1 border-t border-border pt-2 first:border-t-0 first:pt-0">
            <h4 className="text-ui-xs font-medium text-foreground-subtle">Bracket round {round.roundIndex}</h4>
            <ul className="space-y-1.5">
              {round.matches.map((match) => (
                <li key={match.matchId} className="space-y-0.5 text-ui-sm">
                  <div>
                    <span className="font-mono text-ui-xs text-foreground-subtle">{match.matchId}</span>{" "}
                    <span>{match.entrantSeatIds.map((id) => seatLabelForId(id, config, modelLabel)).join(" vs ")}</span>
                    {" → "}
                    <span className="font-medium text-foreground">{seatLabelForId(match.winnerSeatId, config, modelLabel)}</span>
                  </div>
                  <p className="text-ui-xs text-foreground-subtle">{match.rationale}</p>
                  {match.carriedForwardRisks.length > 0 ? (
                    <p className="text-ui-xs text-foreground-subtle">
                      Carried risks: {match.carriedForwardRisks.join("; ")}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </details>
  );
}
