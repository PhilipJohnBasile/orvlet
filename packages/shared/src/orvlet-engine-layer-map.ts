import { z } from "zod";

/**
 * GGUF CPU/Metal layer maps (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md). A map lists
 * half-open decoder-layer ranges (`start <= layer < end`) whose weights llama.cpp places on CPU
 * buffers; every other weight stays on Metal. An empty map is the default all-Metal placement.
 * The Engine checks the ranges against the model's real layer count when it loads.
 */
export const orvletEngineLayerRangeSchema = z
  .object({
    start: z.number().int().min(0).max(4095),
    end: z.number().int().min(1).max(4096),
  })
  .strict();
export type OrvletEngineLayerRange = z.infer<typeof orvletEngineLayerRangeSchema>;

export const orvletEngineLayerRangesSchema = z
  .array(orvletEngineLayerRangeSchema)
  .max(512)
  .superRefine((ranges, ctx) => {
    let previousEnd = 0;
    for (const [index, range] of ranges.entries()) {
      if (range.start < previousEnd || range.end <= range.start) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: "CPU layer ranges must be sorted, non-empty and non-overlapping.",
        });
        return;
      }
      previousEnd = range.end;
    }
  });
export type OrvletEngineLayerRanges = z.infer<typeof orvletEngineLayerRangesSchema>;

/** Where a tuned layer map was measured; the Engine ignores the map on another Mac or other files. */
export const orvletEngineTopologyTuningBindingSchema = z
  .object({
    device: z.string().min(1).max(512),
    modelIdentity: z.string().regex(/^[0-9a-f]{64}$/u),
    cpuLayerRanges: orvletEngineLayerRangesSchema,
    measuredAt: z.string().min(1).max(64),
  })
  .strict();
export type OrvletEngineTopologyTuningBinding = z.infer<typeof orvletEngineTopologyTuningBindingSchema>;

export function sameLayerRanges(
  left: readonly OrvletEngineLayerRange[] | undefined,
  right: readonly OrvletEngineLayerRange[] | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length &&
    left.every((range, index) => range.start === right[index]!.start && range.end === right[index]!.end);
}

/** Decoder layers a map places on CPU buffers. */
export function layerRangeCount(ranges: readonly OrvletEngineLayerRange[]): number {
  return ranges.reduce((total, range) => total + range.end - range.start, 0);
}

/** "Default placement (all Metal)" or "Layers 0–6 on CPU" (end inclusive for people). */
export function describeLayerMap(ranges: readonly OrvletEngineLayerRange[]): string {
  if (ranges.length === 0) return "Default placement (all layers on Metal)";
  const parts = ranges.map((range) =>
    range.end - range.start === 1 ? `${range.start}` : `${range.start}–${range.end - 1}`);
  const count = layerRangeCount(ranges);
  return `${count} layer${count === 1 ? "" : "s"} on CPU (${parts.join(", ")})`;
}
