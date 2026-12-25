import type { OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import type { InferenceMemorySample, ProfilerReading } from "@orvlet/shared/train-and-export";

/**
 * The local Orvlet Engine's memory as one inference reading for the fine-tune memory profiler
 * (specs/train-and-export.md, "Memory profiler"): the engine process's physical footprint (measured),
 * the engine's reservation for what it loaded (its estimate), MLX active memory and the pressure
 * level. Pure.
 */
export function inferenceSampleFromEngineStatus(status: OrvletEngineStatus | null | undefined): ProfilerReading<InferenceMemorySample> {
  if (!status) return { ok: false, reason: "The Orvlet Engine returned no status." };
  const memory = status.memory;
  const footprint = memory.processFootprintBytes ?? undefined;
  if (footprint === undefined) return { ok: false, reason: "The Orvlet Engine reported no process footprint." };
  const model = status.model?.id;
  return {
    ok: true,
    value: {
      ...(model ? { model } : {}),
      footprintBytes: footprint,
      // Metal reservations plus GGUF layers kept on the CPU: what the engine planned for its models.
      estimatedBytes: memory.reservedBytes + (memory.reservedHostBytes ?? 0),
      mlxActiveBytes: memory.mlxActiveBytes,
      pressureLevel: status.conditions.memoryPressure,
    },
  };
}
