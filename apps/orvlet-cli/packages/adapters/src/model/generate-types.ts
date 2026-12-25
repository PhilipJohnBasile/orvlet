import { type PromptCacheUsageObserver } from "./prompt-cache-attribution-row-1386.js";
import type { Logger, ModelInputMessage, ModelStatusSink } from "@orvlet/contracts";
import type { EnvRecord } from "./model-execution.js";
import type { ResolvedAiSdkModelRetryOptions } from "./retry-policy.js";
import type { AiSdkModelRuntime, AiSdkModelTextRequest, ResolvedAiSdkModel } from "./runner-runtime.js";

export interface GenerateTextInput {
  debugDir?: string;
  env: EnvRecord;
  logger?: Logger;
  request: AiSdkModelTextRequest;
  resolveModel: () => ResolvedAiSdkModel;
  resolved: ResolvedAiSdkModel;
  retry: ResolvedAiSdkModelRetryOptions;
  runtime: AiSdkModelRuntime;
  statusSink?: ModelStatusSink;
  promptCacheObserver?: PromptCacheUsageObserver;
  modelIoFullRetentionEnabled: boolean;
  onSignatureRepair?: (repairedMessages: ModelInputMessage[]) => void;
}
