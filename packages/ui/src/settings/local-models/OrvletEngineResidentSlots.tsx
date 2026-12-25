// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { formatModelDisplayName, type OrvletEngineSupervisorState } from "@orvlet/shared";
import { describeOrvletEngineBenchmark, type OrvletEngineBenchmarkReceipt } from "@orvlet/shared/orvlet-engine-runtime";
import { Button } from "@/components/ui/button.js";
import { BenchmarkPublishButton } from "./BenchmarkPublishButton.js";
import { formatTokens } from "./orvletEngineShared.js";

type OrvletEngineResidentSlot = NonNullable<NonNullable<OrvletEngineSupervisorState["status"]>["residentSlots"]>[number];

/** Renders secondary resident slots and explicit multi-slot unload-all controls for OrvletEngineCard. */
export function OrvletEngineResidentSlots({
  slots,
  primaryLoadedId,
  busy,
  onUnloadSlot,
  onUnloadAll,
}: {
  slots: readonly OrvletEngineResidentSlot[];
  primaryLoadedId?: string;
  busy: string | null;
  onUnloadSlot: (modelId: string) => void;
  onUnloadAll: () => void;
}) {
  const extraSlots = slots.filter((slot) => slot.id !== primaryLoadedId);
  if (extraSlots.length === 0) return null;

  return (
    <div className="space-y-1.5 border-t border-border pt-2" data-testid="orvlet-engine-resident-slots">
      <div className="flex items-center justify-between gap-2">
        <span className="text-ui-xs text-foreground-subtle">Additional resident slots</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy !== null}
          data-testid="orvlet-engine-unload-all"
          onClick={onUnloadAll}
        >
          Unload all
        </Button>
      </div>
      {extraSlots.map((slot) => (
        <div key={slot.id} className="flex items-center justify-between gap-2" data-testid={`orvlet-engine-slot:${slot.id}`}>
          <div className="min-w-0 flex-1">
            <p className="truncate text-ui-sm text-foreground" title={slot.id}>
              {formatModelDisplayName(slot.name || slot.id)}
            </p>
            <p className="truncate text-ui-xs tabular-nums text-foreground-subtle">
              {[
                slot.format.toUpperCase(),
                slot.alias ? `alias ${slot.alias}` : undefined,
                slot.contextTokens ? `${formatTokens(slot.contextTokens)} context` : undefined,
                slot.keepLoaded ? "pinned" : undefined,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy !== null}
            data-testid={`orvlet-engine-unload-slot:${slot.id}`}
            onClick={() => onUnloadSlot(slot.id)}
          >
            Unload
          </Button>
        </div>
      ))}
    </div>
  );
}

/** Renders benchmark summary, calibration notes, and the engine's last error inside the status card. */
export function OrvletEngineStatusDiagnostics({
  benchmark,
  calibration,
  lastError,
}: {
  benchmark: OrvletEngineBenchmarkReceipt | null;
  calibration: string | null;
  lastError?: string | null;
}) {
  return (
    <>
      {benchmark ? (
        <p className="text-foreground-subtle" data-testid="orvlet-engine-benchmark-result">
          {`Benchmark of ${benchmark.model.id}: ${describeOrvletEngineBenchmark(benchmark)}.`}
          {benchmark.receiptPath ? ` Receipt: ${benchmark.receiptPath}` : ""}
        </p>
      ) : null}
      {benchmark ? <BenchmarkPublishButton receipt={benchmark} /> : null}
      {calibration ? (
        <p className="text-foreground-subtle" data-testid="orvlet-engine-draft-tree-calibration">{calibration}</p>
      ) : null}
      {lastError ? <p className="text-destructive">{lastError}</p> : null}
    </>
  );
}
