// Endpoints Settings offers to agent launchers (specs/agent-launchers.md): enabled providers on
// this Mac or the local network that use no saved key and have a known protocol. Pure.
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import { ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import type { AgentLauncherProtocol } from "@orvlet/shared/agent-launchers";

export interface LocalLauncherEndpointOption {
  source: "provider" | "orvlet-engine";
  providerId: string;
  name: string;
  baseUrl?: string;
  protocol: AgentLauncherProtocol;
  models: string[];
  /** Context window (tokens) per model id, when the provider configuration states one. */
  contextByModel: Record<string, number>;
}

/** API type of a provider → launcher protocol; Bedrock and unknown types have none. */
export function launcherProtocolOf(apiType: unknown): AgentLauncherProtocol | null {
  if (apiType === "openai-chat-completions") return "openai-chat";
  if (apiType === "openai-responses") return "openai-responses";
  if (apiType === "anthropic-messages") return "anthropic-messages";
  return null;
}

/** Enabled providers on this Mac or the local network that use no saved key. */
function contextByModelOf(models: ReadonlyArray<{ modelId: string; config?: { properties?: { contextWindow?: unknown } | null } | null; effectiveConfig?: { properties?: { contextWindow?: unknown } | null } | null }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const model of models) {
    const value = model.effectiveConfig?.properties?.contextWindow ?? model.config?.properties?.contextWindow;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) out[model.modelId] = value;
  }
  return out;
}

export function localLauncherEndpoints(
  providers: ReadonlyArray<{
    providerId: string;
    providerName?: string | null;
    templateId?: string | null;
    enabled: boolean;
    effectiveConfig: { api?: { type?: unknown; baseUrl?: string | null } | null; access?: unknown };
    models: ReadonlyArray<{ modelId: string; enabled?: boolean; config?: { properties?: { contextWindow?: unknown } | null } | null; effectiveConfig?: { properties?: { contextWindow?: unknown } | null } | null }>;
  }>,
): LocalLauncherEndpointOption[] {
  const options: LocalLauncherEndpointOption[] = [];
  for (const provider of providers) {
    if (provider.templateId === ORVLET_ENGINE_TEMPLATE_ID) {
      if (!provider.enabled) continue;
      options.push({
        source: "orvlet-engine",
        providerId: provider.providerId,
        name: provider.providerName?.trim() || "Orvlet Engine",
        protocol: "openai-chat",
        models: provider.models.filter((model) => model.enabled !== false).map((model) => model.modelId),
        contextByModel: contextByModelOf(provider.models),
      });
      continue;
    }
    const baseUrl = provider.effectiveConfig.api?.baseUrl?.trim();
    const protocol = launcherProtocolOf(provider.effectiveConfig.api?.type);
    if (!provider.enabled || !baseUrl || !protocol || !isLocalNetworkProviderBaseUrl(baseUrl)) continue;
    const access = provider.effectiveConfig.access as { hasApiKey?: boolean } | null | undefined;
    if (access?.hasApiKey) continue;
    options.push({
      source: "provider",
      providerId: provider.providerId,
      name: provider.providerName?.trim() || provider.providerId,
      baseUrl,
      protocol,
      models: provider.models.filter((model) => model.enabled !== false).map((model) => model.modelId),
      contextByModel: contextByModelOf(provider.models),
    });
  }
  return options;
}
