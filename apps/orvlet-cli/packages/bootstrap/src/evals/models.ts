// Model selection for evaluations (specs/evaluations.md): every model must be configured, and a
// model is local when its provider's base URL is on this Mac or the local network.
import { isLocalNetworkProviderBaseUrl, resolvePromptProfile } from "@orvlet/provider";
import type { ModelSelection } from "@orvlet/contracts";
import { completeModelFlag, parseAcpModelFlag } from "../acp/entrypoint.js";
import type { EvaluationModel } from "./runner.js";

type RegistryLike = Omit<Parameters<typeof completeModelFlag>[1], "getModel"> & {
  getProvider(providerId: string): { config?: { api?: { baseUrl?: string } } } | undefined;
  getModel(
    providerId: string,
    modelId: string,
  ):
    | {
        config: {
          properties: {
            promptProfile?: "auto" | "full" | "compact";
            contextWindow?: number;
          };
        };
      }
    | undefined;
};

export function resolveEvaluationModels(input: {
  requested: readonly string[];
  configuredDefault?: ModelSelection | null;
  registry: RegistryLike;
}): EvaluationModel[] {
  const selections: ModelSelection[] =
    input.requested.length > 0
      ? input.requested.map((value) => completeModelFlag(parseAcpModelFlag(value), input.registry))
      : input.configuredDefault
        ? [completeModelFlag(input.configuredDefault, input.registry)]
        : [];
  if (selections.length === 0) {
    throw new Error("No model to evaluate: pass --model <provider>/<model> or set a default model.");
  }
  const models = new Map<string, EvaluationModel>();
  for (const selection of selections) {
    const id = `${selection.providerId}/${selection.modelId}`;
    const provider = input.registry.getProvider(selection.providerId);
    const model = input.registry.getModel(selection.providerId, selection.modelId);
    const baseUrl = provider?.config?.api?.baseUrl;
    const properties = model?.config.properties;
    if (!provider || !properties) throw new Error(`The model ${id} is not configured in Orvlet.`);
    models.set(id, {
      id,
      local: isLocalNetworkProviderBaseUrl(baseUrl),
      promptProfile: resolvePromptProfile({
        preference: properties.promptProfile,
        baseUrl,
        contextWindow: properties.contextWindow,
      }),
    });
  }
  return [...models.values()];
}
