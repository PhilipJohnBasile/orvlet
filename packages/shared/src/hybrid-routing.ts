import { z } from "zod";

export const HYBRID_MODEL_ID = "orvlet-hybrid-auto";
export const HYBRID_MODEL_LABEL = "Hybrid / Auto (local + hosted)";
export const hybridLoadSchema = z.object({
  cpuLoadPerCore: z.number().finite().nonnegative(),
  memoryPressure: z.number().int().min(0).max(2).optional(),
  thermalState: z.number().int().min(0).max(3).optional(),
}).strict();
export type HybridLoad = z.infer<typeof hybridLoadSchema>;
export function hybridMachineLoaded(load: HybridLoad): boolean {
  return load.cpuLoadPerCore >= 0.8 || (load.memoryPressure ?? 0) >= 1 || (load.thermalState ?? 0) >= 2;
}
export const hybridRoutingEvidenceSchema = z.object({
  backend: z.enum(["local", "hosted"]),
  reason: z.enum(["simple->local", "complex->remote", "machine-loaded->remote-without-local-classification"]),
  classification: z.enum(["simple", "complex", "skipped"]),
  load: hybridLoadSchema,
}).strict();
export type HybridRoutingEvidence = z.infer<typeof hybridRoutingEvidenceSchema>;

/** Load admission precedes the classifier, including model construction by the callback. */
export async function classifyHybridRoute(
  rawLoad: HybridLoad,
  classify: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<HybridRoutingEvidence> {
  signal?.throwIfAborted();
  const load = hybridLoadSchema.parse(rawLoad);
  if (hybridMachineLoaded(load)) return {
    backend: "hosted", reason: "machine-loaded->remote-without-local-classification", classification: "skipped", load,
  };
  const classification = await classify();
  signal?.throwIfAborted();
  if (classification !== "simple" && classification !== "complex") {
    throw new Error("Hybrid / Auto classification did not return simple or complex.");
  }
  return { backend: classification === "simple" ? "local" : "hosted",
    reason: classification === "simple" ? "simple->local" : "complex->remote", classification, load };
}
