import { useEffect, useRef, useState } from "react";
import type { OrvletEngineModelDetails } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalServices } from "@/hooks/useServices.js";

/** Explicit existing Benchmark operation; this component owns only transient presentation state. */
export function ModelPlanCalibrationAction({ details, generation, context, budget, onDetailsUpdated }: {
  details: OrvletEngineModelDetails; generation?: number; context?: number; budget?: number;
  onDetailsUpdated: (details: OrvletEngineModelDetails) => void;
}) {
  const service = useOptionalServices()?.providerSettingsService;
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const mounted = useRef(true), active = useRef(false);
  const key = JSON.stringify([details.source, details.id, details.revision, generation, context, budget]);
  const current = useRef(key); current.current = key;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const supported = details.planCalibrationShape?.profile === "qwen3-0.6b-bf16-g64-v1" && details.planCalibrationShape.bits === 8;
  if (!supported || !service) return null;
  return <div className="space-y-1 border-t border-border pt-2" data-testid="model-plan-calibration-action">
    <p className="text-ui-sm text-foreground-subtle">Experimental calibration requires the matching official 4-bit Qwen3 0.6B model loaded at 4K context with normal defaults and FP16 KV. It runs a benchmark and synthetic graph references on this Mac. It downloads no target weights.</p>
    <Button type="button" size="sm" variant="outline" data-testid="model-plan-calibrate"
      disabled={busy || generation === undefined || context !== 4096 || budget === undefined}
      onClick={() => { if (active.current) return; active.current = true; setBusy(true); setError(null);
        void (async () => {
          try {
            const result = await service.benchmarkOrvletEngineModel({ planCalibration: { source: "huggingface", repository: details.id, revision: details.revision } });
            if (!mounted.current || current.current !== key) return;
            if (result.state.generation !== generation || !result.receipt.planCalibration) throw new Error("The Engine changed or returned no calibration. Inspect the model again.");
            const updated = await service.getOrvletEngineModelDetails(details.id, details.format, details.source ?? "huggingface");
            if (!mounted.current || current.current !== key) return;
            if (updated.id !== details.id || updated.revision !== details.revision || updated.measuredPlanGeneration !== generation) throw new Error("The model or Engine changed during calibration. Inspect it again.");
            onDetailsUpdated(updated);
          } catch (failure) {
            if (mounted.current && current.current === key) setError(failure instanceof Error ? failure.message : "Calibration did not finish.");
          } finally { active.current = false; if (mounted.current) setBusy(false); }
        })();
      }}>{busy ? "Calibrating…" : "Calibrate speed"}</Button>
    {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
  </div>;
}
