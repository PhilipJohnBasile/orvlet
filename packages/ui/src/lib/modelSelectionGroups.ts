import { HYBRID_MODEL_ID, HYBRID_MODEL_LABEL } from "@orvlet/shared/hybrid-routing";
import { aiCapabilitySummary } from "@orvlet/shared/ai-capability-limits";
import {
  aiModelLabel,
  hasActiveReasoningLevels,
  orvletModelCapabilities,
  type OrvletModelFacts,
  type SessionAi,
} from "@orvlet/shared/ai-participants";
import {
  ORVLET_ENGINE_TEMPLATE_ID,
  formatModelDisplayName,
  formatProviderDisplayName,
  isOrvletAgentProvider,
  type OrvletProvider,
} from "@orvlet/shared";
import { isLoopbackProviderBaseUrl, modelLifecycleBadge, resolveModelLifecycle, resolveProviderSurface } from "@orvlet/provider";
import type { ModelSelectionView } from "@orvlet/services";
import type { ModelSelectGroup } from "@/ModelConfigSelect.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { shouldShowModelVisionBadge } from "@/lib/modelVisionBadge.js";
import { extensionModelProviderPresentation } from "@/lib/extensionModelSelection.js";
import {
  residentAnnotationForProviderModel,
  residentGroupAnnotation,
  type ResidentLocalModelIndex,
} from "@/lib/residentLocalModels.js";

const ON_DEVICE_PROVIDER_TEMPLATES = new Set(["apple-foundation-models"]);

function supportsRegistryApiFormat(
  selectedProvider: OrvletProvider,
  apiFormat: string | null | undefined,
): boolean {
  if (!apiFormat) return false;
  // Only the Orvlet agent consumes registry models; API format differences are handled at the provider level.
  return isOrvletAgentProvider(selectedProvider);
}

/** Projects a registry model's resolved config into the pure facts `orvletModelCapabilities` consumes. */
export function registryModelFacts(
  config: ModelSelectionView["providers"][number]["models"][number]["config"] | null | undefined,
): OrvletModelFacts {
  const window = config?.properties?.contextWindow;
  return {
    toolCalling:
      config?.properties?.toolCalling ??
      (config?.properties?.supportsToolCall === false ? "text" : "native"),
    supportsImages: config?.properties?.inputFormat?.supportsImage === true,
    supportsReasoning: hasActiveReasoningLevels(config?.optionSpecs?.reasoningLevel),
    ...(typeof window === "number" ? { contextWindow: window } : {}),
  };
}

/** Whether the selected provider's template rule supports saved Engine task presets (row 2927, row 3224). */
export function providerSupportsTaskPresets(
  view: ModelSelectionView | null | undefined,
  providerId: string | null | undefined,
): boolean {
  if (!providerId) return false;
  const provider = view?.providers.find((entry) => entry.providerId === providerId);
  if (!provider) return providerId === ORVLET_ENGINE_TEMPLATE_ID;
  return provider.templateId === ORVLET_ENGINE_TEMPLATE_ID;
}

/**
 * Enriches an opened built-in task's `SessionAi` from the selected model's registry facts while
 * `config.ai` is still `assumed` before the runtime's `AiChanged` event arrives (`specs/multi-ai-chat.md`).
 */
export function enrichSessionAiFromModelView(
  sessionAi: SessionAi,
  view: ModelSelectionView | null | undefined,
  selection: { readonly providerId?: string | null; readonly modelId?: string | null } | null | undefined,
): SessionAi {
  if (sessionAi.ai.runner !== "orvlet" || sessionAi.capabilities.source === "reported") {
    return sessionAi;
  }
  const providerId = selection?.providerId?.trim() || sessionAi.ai.providerId;
  const modelId = selection?.modelId?.trim() || sessionAi.ai.modelId;
  if (!view || !providerId || !modelId) return sessionAi;
  const provider = view.providers.find((entry) => entry.providerId === providerId);
  const model = provider?.models.find((entry) => entry.modelId === modelId);
  if (!provider || !model) return sessionAi;
  const local =
    modelId !== "apple-private-cloud-compute" &&
    (Boolean(provider.templateId && ON_DEVICE_PROVIDER_TEMPLATES.has(provider.templateId)) ||
      isLoopbackProviderBaseUrl(provider.config.api?.baseUrl));
  const safeModelLabel = aiModelLabel(modelId);
  return {
    ai: {
      ...sessionAi.ai,
      providerId,
      ...(safeModelLabel ? { modelId: safeModelLabel } : {}),
      location: local ? "local" : "cloud",
    },
    capabilities: orvletModelCapabilities(registryModelFacts(model.config)),
  };
}

/** Short header chip label for an opened built-in AI task (`Provider · Model`). */
export function builtInAiChipLabel(
  sessionAi: SessionAi,
  selectedModelId: string | null | undefined,
  view: ModelSelectionView | null | undefined,
): string {
  const provider = sessionAi.ai.providerId
    ? view?.providers.find((entry) => entry.providerId === sessionAi.ai.providerId)
    : undefined;
  const providerTitle = formatProviderDisplayName(
    provider?.providerName?.trim() || sessionAi.ai.providerId || sessionAi.ai.title,
  );
  const rawModel = sessionAi.ai.modelId ?? selectedModelId?.trim() ?? "";
  const modelTitle = rawModel ? formatModelDisplayName(rawModel) : "";
  return modelTitle && modelTitle !== providerTitle ? `${providerTitle} · ${modelTitle}` : providerTitle;
}

/**
 * Menu label and hover text for a model id: a file-path or repo-path id reads as its clean model
 * name and keeps the full id on hover (specs/provider-neutral-models.md "Model presentation").
 */
export function modelDisplayNameFields(modelId: string): { name: string; title?: string } {
  const name = modelId === HYBRID_MODEL_ID ? HYBRID_MODEL_LABEL : formatModelDisplayName(modelId);
  return name === modelId ? { name } : { name, title: modelId };
}

export function buildRegistryModelSelectGroups(
  selectedProvider: OrvletProvider,
  view: ModelSelectionView,
  residentLocalModels?: ResidentLocalModelIndex | null,
): ModelSelectGroup[] {
  return view.providers.flatMap<ModelSelectGroup>((provider) => {
    const providerDisplayLabel = formatProviderDisplayName(
      provider.providerName?.trim() || provider.providerId,
    );
    // An extension model provider (specs/extensions-model-providers.md) has no API format.
    const extension = extensionModelProviderPresentation(provider);
    if (extension) {
      if (!isOrvletAgentProvider(selectedProvider)) return [];
      return [
        {
          key: `registry-provider:${provider.providerId}`,
          label: providerDisplayLabel,
          labelBadge: extension.badge,
          logo: provider.config.logo ?? undefined,
          items: provider.models.map(({ modelId, config }) => {
            const optionsLabel = aiCapabilitySummary(orvletModelCapabilities(registryModelFacts(config))).join(" · ");
            return {
              key: `registry-provider:${provider.providerId}:${modelId}`,
              value: encodeCustomModelValue(provider.providerId, modelId),
              name: extension.modelTitle(modelId) ?? formatModelDisplayName(modelId),
              providerLabel: providerDisplayLabel,
              ...(provider.config.logo ? { providerLogo: provider.config.logo } : {}),
              title: `${modelId} · ${extension.badge}`,
              ...(optionsLabel ? { optionsLabel } : {}),
              ...(shouldShowModelVisionBadge(config.properties?.inputFormat?.supportsImage)
                ? { supportsVisionInput: true }
                : {}),
            };
          }),
        },
      ];
    }
    if (!supportsRegistryApiFormat(selectedProvider, provider.config.api?.type)) {
      return [];
    }

    // Availability records apply only on the provider's own surface
    // (specs/model-capability-lifecycle.md).
    const surface = resolveProviderSurface({
      baseUrl: provider.config.api?.baseUrl ?? null,
      credentialSourceType: provider.config.access?.credentialSource?.type ?? null,
    });
    const local =
      Boolean(provider.templateId && ON_DEVICE_PROVIDER_TEMPLATES.has(provider.templateId)) ||
      isLoopbackProviderBaseUrl(provider.config.api?.baseUrl);
    const items = provider.models.map(({ modelId, config }) => {
      const badgeLabel = modelLifecycleBadge(
        resolveModelLifecycle({ records: config.properties?.lifecycle ?? null, surface }),
      );
      const optionsLabel = aiCapabilitySummary(orvletModelCapabilities(registryModelFacts(config))).join(" · ");
      const resident = residentAnnotationForProviderModel(provider, modelId, residentLocalModels);
      return {
        key: `registry-provider:${provider.providerId}:${modelId}`,
        value: encodeCustomModelValue(provider.providerId, modelId),
        providerLabel: providerDisplayLabel,
        ...(provider.config.logo ? { providerLogo: provider.config.logo } : {}),
        ...modelDisplayNameFields(modelId),
        ...(badgeLabel ? { badgeLabel } : {}),
        ...(resident ? resident : {}),
        ...(optionsLabel ? { optionsLabel } : {}),
        ...(shouldShowModelVisionBadge(config.properties?.inputFormat?.supportsImage)
          ? { supportsVisionInput: true }
          : {}),
      };
    });
    const groupResident = residentGroupAnnotation(
      residentLocalModels,
      items.some((item) => Boolean(item.residentLabel)),
    );
    return [
      {
        key: `registry-provider:${provider.providerId}`,
        label: providerDisplayLabel,
        logo: provider.config.logo ?? undefined,
        placement: local ? ("local" as const) : ("cloud" as const),
        ...(groupResident ? groupResident : {}),
        items,
      },
    ];
  });
}

export function resolveModelDisplayName(
  modelGroups: readonly ModelSelectGroup[],
  value: string,
): string | null {
  for (const group of modelGroups) {
    const matched = group.items.find((item) => item.value === value);
    if (matched) return matched.name;
  }

  const modelName = decodeCustomModelValue(value)?.modelName;
  return modelName ? formatModelDisplayName(modelName) : null;
}
