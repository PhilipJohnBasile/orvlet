// Main-process pure-CPU IPC handler for Orvlet Sovereign Model Foundry (specs/model-foundry.md).
import type { ModelFoundryRequest, TrainingResult } from "@orvlet/shared/train-and-export";
import { executeModelFoundryAction } from "@orvlet/services/model-foundry";

/** Executes one validated Model Foundry action on CPU without touching GPU or training locks. */
export async function handleModelFoundryRequest(
  request: ModelFoundryRequest,
): Promise<TrainingResult> {
  const modelFoundry = await executeModelFoundryAction(request.action);
  return {
    ok: true,
    modelFoundry,
  };
}
