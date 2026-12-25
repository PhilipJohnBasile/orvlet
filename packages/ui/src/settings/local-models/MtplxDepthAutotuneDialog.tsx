import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Button } from "@/components/ui/button.js";
import { formatBytes } from "./orvletEngineShared.js";

/** Engine power policy and macOS conditions at one instant (row 1115). */
export interface MtpDepthTuneConditions {
  readonly powerMode: string;
  readonly dutyCycle: number;
  /** 0 nominal, 1 fair, 2 serious, 3 critical. */
  readonly thermalState: number;
  readonly lowPowerMode: boolean;
  readonly powerSource: string;
}

export interface MtpDepthAutotuneReceipt {
  readonly version: string;
  readonly createdAt: string;
  readonly model: string;
  readonly machine: {
    readonly chip: string;
    readonly memoryBytes: number;
    readonly osVersion: string;
  };
  readonly candidates: readonly {
    /** `null` is ordinary target-only decoding without MTP. */
    readonly depth: number | null;
    readonly samples: readonly {
      readonly outputTokens: number;
      readonly generationTokensPerSecond: number;
      readonly durationMs: number;
      /** Byte-identical to ordinary decoding's output in the same trial (row 505). */
      readonly matchesBaseline?: boolean;
    }[];
    readonly medianGenerationTokensPerSecond: number;
    readonly outputMatchesBaseline?: boolean;
  }[];
  /** `null` recommends plain decoding and removes a previous MTP depth from the preset. */
  readonly bestDepth: number | null;
  readonly receiptPath?: string;
  readonly alias?: string;
  readonly loadedAt?: number;
  /** The binding a saved winner carries (row 505). */
  readonly device?: string;
  readonly modelIdentity?: string;
  readonly format?: "mlx" | "gguf";
  /** Conditions across the sweep (row 1115). */
  readonly conditions?: {
    readonly start: MtpDepthTuneConditions;
    readonly end: MtpDepthTuneConditions;
    readonly worstThermalState: number;
    readonly minimumDutyCycle: number;
    readonly lowPowerModeObserved: boolean;
    readonly powerSources: readonly string[];
    readonly powerModes: readonly string[];
    readonly recommendationWithheld: readonly string[];
  };
}

const THERMAL_NAMES = ["nominal", "fair", "serious", "critical"] as const;
const WITHHELD_NAMES: Record<string, string> = {
  "thermal-serious": "the Mac reached serious thermal pressure",
  "thermal-critical": "the Mac reached critical thermal pressure",
  throttled: "the Engine power mode slowed decoding",
  "power-changed": "the power source or power mode changed",
};

/** Reasons the measured winner must not be applied; empty when it may be. */
export function mtpDepthWithheldReasons(result: Pick<MtpDepthAutotuneReceipt, "conditions">): readonly string[] {
  return result.conditions?.recommendationWithheld ?? [];
}

/** One line describing the conditions the sweep ran under, or nothing for an older receipt. */
export function mtpDepthConditionsSummary(result: Pick<MtpDepthAutotuneReceipt, "conditions">): string {
  const conditions = result.conditions;
  if (!conditions) return "";
  const source = conditions.powerSources.map((value) => (value === "ac" ? "power adapter" : value)).join(" then ");
  return `Thermal state: ${THERMAL_NAMES[conditions.worstThermalState] ?? "unknown"} at worst. Power: ${source}, ` +
    `${conditions.powerModes.join(" then ")} mode${conditions.lowPowerModeObserved ? ", Low Power Mode on" : ""}. ` +
    `Lowest decode duty cycle: ${Math.round(conditions.minimumDutyCycle * 100)}%.`;
}

/** "Matches plain decoding", "Differs from plain decoding" or nothing when not measured. */
export function mtpDepthCorrectnessLabel(candidate: { depth: number | null; outputMatchesBaseline?: boolean }): string {
  if (candidate.depth === null) return candidate.outputMatchesBaseline === undefined ? "" : "Reference";
  if (candidate.outputMatchesBaseline === undefined) return "Not compared";
  return candidate.outputMatchesBaseline ? "Matches plain decoding" : "Differs from plain decoding";
}

export interface MtpDepthAutotuneResult extends MtpDepthAutotuneReceipt {
  readonly engineGeneration: number;
}

export function mtpDepthCandidateName(depth: number | null): string {
  return depth === null ? "Plain decoding" : `MTP depth ${depth}`;
}

export function MtplxDepthAutotuneDetails({ result }: { result: MtpDepthAutotuneResult }) {
  return (
    <div className="space-y-3">
      <p className="text-ui-sm text-foreground" role="status" data-testid="mtp-depth-recommendation">
        {mtpDepthWithheldReasons(result).length > 0 ? "Fastest measured" : "Recommended"}:{" "}
        {mtpDepthCandidateName(result.bestDepth)}
      </p>
      {result.conditions ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="mtp-depth-conditions">
          {mtpDepthConditionsSummary(result)}
        </p>
      ) : null}
      {mtpDepthWithheldReasons(result).length > 0 ? (
        <p className="text-ui-sm text-foreground" role="alert" data-testid="mtp-depth-withheld">
          Not recommended: {mtpDepthWithheldReasons(result).map((reason) => WITHHELD_NAMES[reason] ?? reason).join("; ")}{" "}
          during the measurement. Let the Mac cool, keep it on one power source in Performance or Balanced mode, and
          tune again.
        </p>
      ) : null}
      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-left text-ui-sm">
          <thead className="border-b border-border text-foreground-subtle">
            <tr>
              <th scope="col" className="px-3 py-2 font-medium">Candidate</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Median output tokens/s</th>
              <th scope="col" className="px-3 py-2 font-medium">Output</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Runs</th>
            </tr>
          </thead>
          <tbody>
            {result.candidates.map((candidate) => (
              <tr key={candidate.depth ?? "plain"} className="border-b border-border last:border-b-0">
                <th scope="row" className="px-3 py-2 font-medium">
                  {mtpDepthCandidateName(candidate.depth)}
                  {candidate.depth === result.bestDepth
                    ? mtpDepthWithheldReasons(result).length > 0 ? " · Fastest" : " · Recommended"
                    : ""}
                </th>
                <td className="px-3 py-2 text-right font-mono tabular-nums">
                  {candidate.medianGenerationTokensPerSecond.toFixed(1)}
                </td>
                <td className="px-3 py-2" data-testid="mtp-depth-correctness">
                  {mtpDepthCorrectnessLabel(candidate)}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {candidate.samples.length}
                  <span className="block text-ui-xs text-foreground-subtle">
                    {candidate.samples
                      .map(
                        (sample) =>
                          `${sample.outputTokens} tokens · ${sample.generationTokensPerSecond.toFixed(1)} tokens/s · ${(sample.durationMs / 1_000).toFixed(2)} s`,
                      )
                      .join("; ")}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        These results use measured local Engine generations. Prompts and generated text are not saved.
        {result.receiptPath ? ` Local receipt: ${result.receiptPath}` : " The receipt remains on this Mac."}
      </p>
      <p className="text-ui-xs text-foreground-subtle">
        Only a depth whose output matched plain decoding on every run can be recommended. Applying saves this choice
        in the selected model preset for its next load, together with this Mac and the model files it was measured
        on; on another Mac or after the model changes, the Engine uses plain decoding until you tune again. The
        current Engine stays loaded as it is.
      </p>
    </div>
  );
}

export function MtplxDepthAutotuneActions({
  result,
  applying,
  canApply,
  onOpenChange,
  onApply,
}: {
  result: MtpDepthAutotuneResult | null;
  applying: boolean;
  canApply: boolean;
  onOpenChange(open: boolean): void;
  onApply(): void;
}) {
  return (
    <DialogFooter>
      <Button type="button" variant="outline" disabled={applying} onClick={() => onOpenChange(false)}>
        Close
      </Button>
      <Button
        type="button"
        disabled={!result || !canApply || applying || mtpDepthWithheldReasons(result).length > 0}
        onClick={onApply}
        data-testid="mtp-depth-apply"
      >
        {applying
          ? "Applying…"
          : !result
            ? "No result"
            : mtpDepthWithheldReasons(result).length > 0
              ? "Tune again to apply"
            : result.bestDepth === null
              ? "Apply plain decoding on next load"
              : `Apply depth ${result.bestDepth} on next load`}
      </Button>
    </DialogFooter>
  );
}

export function MtplxDepthAutotuneDialog({
  result,
  open,
  applying,
  canApply,
  onOpenChange,
  onApply,
}: {
  result: MtpDepthAutotuneResult | null;
  open: boolean;
  applying: boolean;
  canApply: boolean;
  onOpenChange(open: boolean): void;
  onApply(): void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Orvlet MTP depth results</DialogTitle>
          <DialogDescription>
            {result
              ? `Measured ${result.model} on ${result.machine.chip} (${formatBytes(result.machine.memoryBytes)} unified memory, macOS ${result.machine.osVersion}).`
              : "No depth measurements are available."}
          </DialogDescription>
        </DialogHeader>
        {result ? <MtplxDepthAutotuneDetails result={result} /> : null}
        <MtplxDepthAutotuneActions
          result={result}
          applying={applying}
          canApply={canApply}
          onOpenChange={onOpenChange}
          onApply={onApply}
        />
      </DialogContent>
    </Dialog>
  );
}
