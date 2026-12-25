import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
export { saveMtpDepthWinner } from "@orvlet/shared/orvlet-engine";
export type { MtpTunablePreset, MtpDepthPresetUpdate } from "@orvlet/shared/orvlet-engine";

/** Loaded timestamps fence a unload/reload of the same model inside one process generation. */
export function isMtpDepthReceiptCurrent(result: {
  model: string; alias?: string; loadedAt?: number; engineGeneration: number;
}, state: OrvletEngineSupervisorState | undefined): boolean {
  return state?.process === "running" && state.generation === result.engineGeneration &&
    result.loadedAt !== undefined && state.status?.model?.id === result.model &&
    (state.status.model.alias ?? undefined) === result.alias && state.status.model.loadedAt === result.loadedAt;
}
