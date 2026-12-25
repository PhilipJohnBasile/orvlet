// Extension models in the composer's model picker (specs/extensions-model-providers.md, "Where the
// models are offered"). They are not part of the Host's Provider Registry: the renderer reads the
// allowed providers of the workspace's extensions (`extensions/list`) and adds them to the
// composer's own model selection view, after the configured providers. The Host's view, its model
// selection service and every other model picker are unchanged.
import {
  EXTENSION_MODEL_REASONING_LEVEL,
  isExtensionModelProviderId,
  parseExtensionModelProviderId,
  type ModelSelection,
  type OrvletExtensionInfo,
  type OrvletExtensionsListResult,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";

type ExtensionModelProviderInfo = NonNullable<OrvletExtensionInfo["modelProviders"]>[number];
type ProviderView = ModelSelectionView["providers"][number];
type ModelView = ProviderView["models"][number];

/** An allowed provider of a loaded extension, as the composer offers it. */
export interface ExtensionModelProviderOption {
  providerId: string;
  extensionId: string;
  title: string;
  models: ExtensionModelProviderInfo["models"];
}

/** The allowed model providers of the extensions that load for the workspace. */
export function allowedExtensionModelProviders(
  list: Pick<OrvletExtensionsListResult, "extensions"> | null | undefined,
): ExtensionModelProviderOption[] {
  if (!list) return [];
  return list.extensions.flatMap((extension) =>
    extension.status !== "loaded"
      ? []
      : (extension.modelProviders ?? []).flatMap((provider) => {
          const parsed = parseExtensionModelProviderId(provider.providerId);
          if (!provider.allowed || !parsed || parsed.extensionId !== extension.id) return [];
          return [
            {
              providerId: provider.providerId,
              extensionId: extension.id,
              title: provider.title,
              models: provider.models,
            },
          ];
        }),
  );
}

interface ExtensionProviderPresentation {
  extensionId: string;
  modelTitles: ReadonlyMap<string, string>;
}

// The presentation of the provider views this module made, for the picker's group builder.
const presentations = new WeakMap<ProviderView, ExtensionProviderPresentation>();

/**
 * The badge and model titles of a provider view this module added to a composer view; undefined for
 * every provider of the Host's registry.
 */
export function extensionModelProviderPresentation(
  provider: ProviderView,
): { badge: string; modelTitle(modelId: string): string | undefined } | undefined {
  const presentation = presentations.get(provider);
  if (!presentation) return undefined;
  return {
    badge: `From extension ${presentation.extensionId}`,
    modelTitle: (modelId) => presentation.modelTitles.get(modelId),
  };
}

function toProviderView(option: ExtensionModelProviderOption): ProviderView {
  const view: ProviderView = Object.freeze({
    providerId: option.providerId,
    providerName: option.title,
    // No endpoint, access or API format: an extension provider has no provider configuration.
    config: Object.freeze({}),
    models: Object.freeze(option.models.map(toModelView)),
  });
  presentations.set(view, {
    extensionId: option.extensionId,
    modelTitles: new Map(option.models.map((model) => [model.id, model.title])),
  });
  return view;
}

function toModelView(model: ExtensionModelProviderInfo["models"][number]): ModelView {
  return Object.freeze({
    modelId: model.id,
    config: {
      enabled: true,
      properties: {
        requiresMfjsToolSchema: false,
        contextWindow: model.contextWindow,
        inputFormat: {
          supportsText: true,
          supportsImage: model.images,
          supportsVideo: false,
          supportsAudio: false,
          supportsPdf: false,
        },
        outputFormat: { supportsText: true },
        supportsToolCall: model.tools,
        supportsJsonSchemaOutput: false,
        supportsNativeWebSearch: false,
        supportsMidConversationSystem: false,
      },
      optionSpecs: {
        reasoningLevel: { values: [EXTENSION_MODEL_REASONING_LEVEL], map: "{}" },
        maxOutputTokens: { max: model.maxOutputTokens, map: "{}" },
      },
    },
  } as ModelView);
}

/**
 * The composer's view with the allowed extension providers after the Host's providers. An
 * extension selection becomes the effective selection only while its model is offered; otherwise
 * the Host's result (no effective selection) stands and the composer asks for a model.
 */
export function withExtensionModelProviders(
  view: ModelSelectionView,
  providers: readonly ExtensionModelProviderOption[],
  selection: ModelSelection | null | undefined,
): ModelSelectionView {
  if (providers.length === 0) return view;
  const known = new Set(view.providers.map((provider) => provider.providerId));
  const added = providers.filter((provider) => !known.has(provider.providerId)).map(toProviderView);
  if (added.length === 0) return view;
  const offered =
    selection &&
    isExtensionModelProviderId(selection.providerId) &&
    added.some(
      (provider) =>
        provider.providerId === selection.providerId &&
        provider.models.some((model) => model.modelId === selection.modelId),
    );
  const { selectionIssue: _issue, effectiveSelection: _effective, ...rest } = view;
  return Object.freeze({
    ...(offered ? rest : view),
    providers: Object.freeze([...view.providers, ...added]),
    ...(offered
      ? {
          effectiveSelection: Object.freeze({
            providerId: selection.providerId,
            modelId: selection.modelId,
            options: Object.freeze({ reasoningLevel: EXTENSION_MODEL_REASONING_LEVEL }),
          }),
        }
      : {}),
  });
}
