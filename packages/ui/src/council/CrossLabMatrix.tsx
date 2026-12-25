// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Interactive 5x5 Cross-Examination Matrix (specs/cross-lab-5x5-council.md).
import { useState } from "react";
import type {
  CrossLabDisposition,
  CrossLabWave1SeatResult,
  CrossLabWave2Ballot,
} from "@orvlet/shared/model-comparisons";
import { Badge } from "@/components/ui/badge.js";
import { cn } from "@/components/lib/utils.js";

interface CrossLabMatrixProps {
  seats: readonly CrossLabWave1SeatResult[];
  ballots: readonly CrossLabWave2Ballot[];
}

const DISPOSITION_LABEL: Record<CrossLabDisposition, string> = {
  agree: "Agree",
  concede: "Concede",
  amend: "Amend",
  rebut: "Rebut",
};

const DISPOSITION_STYLE: Record<CrossLabDisposition, string> = {
  agree: "border-border bg-surface text-foreground",
  concede: "border-success/50 bg-success/10 text-foreground",
  amend: "border-warning/60 bg-warning/10 text-foreground",
  rebut: "border-destructive/50 bg-destructive/10 text-destructive",
};

export function CrossLabMatrix({ seats, ballots }: CrossLabMatrixProps) {
  const [selectedCell, setSelectedCell] = useState<{ fromSeatId: string; targetSeatId: string } | null>(null);
  const ballotBySeat = new Map(ballots.map((b) => [b.seatId, b]));
  const seatById = new Map(seats.map((s) => [s.seatId, s]));

  const activeEntry = selectedCell
    ? ballotBySeat.get(selectedCell.fromSeatId)?.peerCrossExam.find((e) => e.targetSeatId === selectedCell.targetSeatId)
    : undefined;

  return (
    <section className="space-y-2.5" aria-labelledby="cross-lab-matrix-heading" data-testid="cross-lab-matrix">
      <div>
        <h3 id="cross-lab-matrix-heading" className="text-ui-base font-medium text-foreground">
          5×5 Cross-Examination Matrix
        </h3>
        <p className="text-ui-xs text-foreground-subtle">
          Rows show each seat&apos;s disposition toward its peers in columns. Select any cell to inspect the claim reference and rebuttal.
        </p>
      </div>
      <div className="overflow-x-auto rounded-xl border border-border bg-card">
        <table className="w-full text-ui-xs">
          <thead className="border-b border-border text-foreground-subtle">
            <tr>
              <th scope="col" className="px-3 py-2 text-left font-medium">Reviewer \ Target</th>
              {seats.map((seat) => (
                <th key={seat.seatId} scope="col" className="px-2.5 py-2 text-left font-medium" title={seat.title}>
                  <span className="font-mono">{seat.seatId}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {seats.map((rowSeat) => {
              const ballot = ballotBySeat.get(rowSeat.seatId);
              return (
                <tr key={rowSeat.seatId}>
                  <th scope="row" className="px-3 py-2 text-left font-medium text-foreground">
                    <span className="font-mono text-foreground-subtle">{rowSeat.seatId}</span>{" "}
                    <span className="font-normal">{rowSeat.title}</span>
                  </th>
                  {seats.map((colSeat) => {
                    if (rowSeat.seatId === colSeat.seatId) {
                      return (
                        <td key={colSeat.seatId} className="px-2.5 py-2 text-foreground-subtle">
                          —
                        </td>
                      );
                    }
                    const exam = ballot?.peerCrossExam.find((entry) => entry.targetSeatId === colSeat.seatId);
                    if (!exam) {
                      return (
                        <td key={colSeat.seatId} className="px-2.5 py-2 text-foreground-subtle">
                          {ballot?.status === "pending" ? "…" : "n/a"}
                        </td>
                      );
                    }
                    const isSelected =
                      selectedCell?.fromSeatId === rowSeat.seatId &&
                      selectedCell?.targetSeatId === colSeat.seatId;
                    return (
                      <td key={colSeat.seatId} className="px-2 py-1.5">
                        <button
                          type="button"
                          data-testid={`cross-lab-matrix-cell-${rowSeat.seatId}-${colSeat.seatId}`}
                          aria-pressed={isSelected}
                          onClick={() =>
                            setSelectedCell(
                              isSelected ? null : { fromSeatId: rowSeat.seatId, targetSeatId: colSeat.seatId },
                            )
                          }
                          className={cn(
                            "rounded-md border px-2 py-0.5 text-ui-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                            DISPOSITION_STYLE[exam.disposition],
                            isSelected && "ring-2 ring-ring",
                          )}
                        >
                          {DISPOSITION_LABEL[exam.disposition]}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {activeEntry && selectedCell ? (
        <div
          data-testid="cross-lab-matrix-detail"
          className="space-y-1.5 rounded-xl border border-border bg-surface p-3 text-ui-sm"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {selectedCell.fromSeatId} ({seatById.get(selectedCell.fromSeatId)?.title}) → {selectedCell.targetSeatId} ({seatById.get(selectedCell.targetSeatId)?.title})
            </span>
            <Badge variant="outline">{DISPOSITION_LABEL[activeEntry.disposition]}</Badge>
          </div>
          <p className="text-ui-xs text-foreground-subtle">Claim reference: {activeEntry.claimRef}</p>
          <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground">{activeEntry.response}</p>
        </div>
      ) : null}
    </section>
  );
}
