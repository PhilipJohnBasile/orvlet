import type { Logger, ModelOptions, ModelRequestDependencies, ModelStatusSink } from "@orvlet/contracts";
import type { RegistryModelConfig, RegistryProviderConfig } from "@orvlet/provider";
import type { AiSdkModelExecutionConfig, AiSdkNetworkConfig, EnvRecord } from "./model-execution.js";
import type { AiSdkModelRetryOptions } from "./retry-policy.js";
import type { AiSdkModelRuntime } from "./runner-runtime.js";

export interface AiSdkModelAdapterOptions {
  workspaceLookaside?: AiSdkModelExecutionConfig["workspaceLookaside"];
  defaultHeaders?: AiSdkModelExecutionConfig["defaultHeaders"];
  network?: AiSdkNetworkConfig;
  runtime?: AiSdkModelRuntime;
  env?: EnvRecord;
  debugDir?: string;
  logger?: Logger;
  retry?: AiSdkModelRetryOptions;
  statusSink?: ModelStatusSink;
  streamIdleTimeoutMs?: number;
  modelIoFullRetentionEnabled?: boolean;
  /** The network transport under every provider layer; tests route a public endpoint to a local fake. */
  transport?: typeof globalThis.fetch;
}

export interface CreateAiSdkModelOptions {
  providerId: string;
  /** Validated snapped profile key; tags only the Host request, never registry configuration. */
  profileHomeKey?: string;
  providerTemplateId?: string | null;
  modelId: string;
  providerConfig: RegistryProviderConfig;
  modelConfig: RegistryModelConfig;
  displayName?: string;
  options?: ModelOptions;
  requestDependencies?: ModelRequestDependencies;
}
