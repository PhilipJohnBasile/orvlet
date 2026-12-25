import type { IProviderSettingsService } from "../../model-provider/providerFacadeServices.js";

// "Use as model provider" (specs/agent-built-inference-engines.md, "Model provider"): an ordinary
// personal OpenAI-compatible provider whose key is the served engine's bearer token.
type ProviderSettings = Pick<IProviderSettingsService, "getView" | "createPersonalProvider" | "addPersonalModel" | "savePersonalProviderOverlay">;

export function createEngineBuildProviders(settings: ProviderSettings) {
  const byName = async (providerName: string) =>
    (await settings.getView()).providers.find((candidate) => candidate.providerName === providerName) ?? null;
  return {
    find: async (providerName: string): Promise<{ providerId: string } | null> => {
      const found = await byName(providerName);
      return found ? { providerId: found.providerId } : null;
    },
    register: async ({ providerName, baseUrl, apiKey, modelId, contextTokens, createIfMissing }: {
      providerName: string; baseUrl: string; apiKey: string; modelId: string; contextTokens?: number; createIfMissing: boolean;
    }): Promise<{ providerId: string } | null> => {
      let providerId = (await byName(providerName))?.providerId;
      if (!providerId) {
        if (!createIfMissing) return null;
        providerId = (
          await settings.createPersonalProvider({
            // A custom provider (initialModels require one), OpenAI-compatible at the served endpoint.
            providerName,
            initialConfig: { api: { type: "openai-chat-completions", baseUrl } },
            initialModels: [{ modelId, ...(contextTokens ? { contextWindow: contextTokens } : {}) }],
          } as never)
        ).providerId;
      }
      const provider = (await settings.getView()).providers.find((candidate) => candidate.providerId === providerId);
      if (provider && !provider.models.some((model) => model.modelId === modelId)) {
        await settings.addPersonalModel(providerId as never, modelId as never, { enabled: true, ...(contextTokens ? { properties: { contextWindow: contextTokens } } : {}) } as never);
      }
      await settings.savePersonalProviderOverlay(providerId as never, {
        group: "standard-personal",
        api: { type: "openai-chat-completions", baseUrl },
        access: { type: "api-key", apiKey },
      } as never, { enabled: true } as never);
      return { providerId };
    },
  };
}
