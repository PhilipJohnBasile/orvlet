import {
  orvletEngineDraftHeadResetSchema,
  type OrvletEngineDraftHeadReset,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared/orvlet-engine";
import type { OrvletEnginePort } from "./orvletEnginePort.js";

export interface OrvletEngineDraftHeadOperations {
  /** Row 2765: clear learned draft-head corpus and artifacts without touching base model weights. Never starts the engine. */
  resetOrvletEngineDraftHeadSelfTraining(model?: string): Promise<{
    readonly state: OrvletEngineSupervisorState;
    readonly reset: OrvletEngineDraftHeadReset;
  }>;
}

export function createOrvletEngineDraftHeadOperations(
  orvletEngine?: OrvletEnginePort,
): OrvletEngineDraftHeadOperations {
  const engineUnavailable = () =>
    Promise.reject(new Error("The Orvlet Engine runs only in the Orvlet desktop app on this Mac."));
  if (!orvletEngine) {
    return {
      resetOrvletEngineDraftHeadSelfTraining: engineUnavailable,
    };
  }
  return {
    resetOrvletEngineDraftHeadSelfTraining: async (model) => {
      const result = await (orvletEngine.resetDraftHeadSelfTraining?.(model) ?? engineUnavailable());
      return {
        state: result.state,
        reset: orvletEngineDraftHeadResetSchema.parse(result.reset),
      };
    },
  };
}
