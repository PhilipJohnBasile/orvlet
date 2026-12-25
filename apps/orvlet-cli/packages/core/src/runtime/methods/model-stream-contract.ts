import type { ForkStepSnapshot } from "../fork-prefix.js";
import type { runWithModelInvocationContext } from "../deps.js";
import type { RunModelTextRequestOptions, RuntimeModelTextResult } from "../types.js";

export type ModelStreamRequest = {
  tasteAttribution?: import("@orvlet/shared").TasteReplyAttribution;
  options: RunModelTextRequestOptions;
  modelInvocationContext: Parameters<typeof runWithModelInvocationContext>[0];
  modelRequest: Parameters<RunModelTextRequestOptions["model"]["streamText"]>[0];
  executionModelSelection: Pick<RunModelTextRequestOptions["model"], "providerId" | "modelId">;
  stepSnapshot: ForkStepSnapshot | undefined;
  contextUsageBreakdown: NonNullable<RuntimeModelTextResult["contextUsageBreakdown"]>;
  contextUsageDetail?: RuntimeModelTextResult["contextUsageDetail"];
};
