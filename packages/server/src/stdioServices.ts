import { ICouncilChannelService } from "@orvlet/services/council-channel";
import { ICouncilRuntimeHub } from "@orvlet/services/council-runtime";
import { createLocalServices, type OrvletAgentCommandResolver } from "@orvlet/services/node";
import { INativeRetrievalBridgeService } from "@orvlet/services/retrieval/nativeRetrievalBridgeService";
import {
  parseServiceAuthorityMode,
  ORVLET_REMOTE_HTTP_PROXY_ENV_KEY,
  ORVLET_REMOTE_NO_PROXY_ENV_KEY,
  ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
} from "@orvlet/shared";
import { createCouncilChannelService } from "./councilChannelService.js";
import {
  createCouncilHostRuntime,
  ICouncilHostRuntime,
  type CouncilHostRuntimeOptions,
} from "./councilHostRuntime.js";

interface CreateStdioServicesOptions {
  env?: Record<string, string | undefined>;
  orvletBuiltinProviderConfigFilePath: string;
  orvletAgentCommandResolver?: OrvletAgentCommandResolver;
  councilHostRuntime?: CouncilHostRuntimeOptions;
}

interface RemoteAgentNetworkOptions {
  httpProxy?: string;
  noProxy?: string;
}

function resolveRemoteAgentNetworkFromEnv(
  env: Record<string, string | undefined>,
): RemoteAgentNetworkOptions | undefined {
  if (env[ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY]?.trim() !== "1") {
    return undefined;
  }
  return {
    httpProxy: env[ORVLET_REMOTE_HTTP_PROXY_ENV_KEY]?.trim() || undefined,
    noProxy: env[ORVLET_REMOTE_NO_PROXY_ENV_KEY]?.trim() || undefined,
  };
}

export function createStdioServices(options: CreateStdioServicesOptions) {
  const env = options.env ?? process.env;
  const authorityModeParseResult = parseServiceAuthorityMode(env);
  const remoteAgentNetwork = resolveRemoteAgentNetworkFromEnv(env);
  // Remote Desktop presentation capability must enter the services chain through the authority mode received by the stdio entry.
  // Test injection resolver used only to pre-observe the final order in spawn; does not change the production default resolver.
  const services = createLocalServices({
    orvletBuiltinProviderConfigFilePath: options.orvletBuiltinProviderConfigFilePath,
    serviceAuthorityMode: authorityModeParseResult.mode,
    orvletAgentCommandResolver: options.orvletAgentCommandResolver,
    remoteAgentNetwork,
  });

  const councilHostRuntime = createCouncilHostRuntime(options.councilHostRuntime);
  const councilChannelService = createCouncilChannelService({
    runtime: councilHostRuntime,
    logger: options.councilHostRuntime?.logger,
  });
  services.register(ICouncilHostRuntime, councilHostRuntime);
  services.register(ICouncilChannelService, councilChannelService.service);
  services.register(ICouncilRuntimeHub, councilHostRuntime.hub);
  services.register(INativeRetrievalBridgeService, councilHostRuntime.retrievalBridge);

  return {
    authorityModeParseResult,
    services,
    councilHostRuntime,
    councilChannelService,
  };
}
