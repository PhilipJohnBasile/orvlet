// The session's extension branch for model choices (specs/extensions-model-providers.md): extension
// model providers are not part of the Provider Registry, so a selection whose provider id is
// `ext:<extension id>:<provider id>` is resolved against the task's extension session instead, and
// only while that session offers the provider (allowed for the extension's current source).
import { ModelErrorCode, ModelProtocolError, type ModelSelection } from "@orvlet/contracts";
import {
  EXTENSION_MODEL_REASONING_LEVEL,
  isExtensionModelProviderId,
  type OrvletModelOption,
} from "@orvlet/shared";
import type { ExtensionModelProvider } from "../extensions/index.js";
import { parseProviderQualifiedModelSelection } from "./provider-registry-selection.js";
import type { RuntimeModelFactory } from "./provider-registry-model-runtime.js";

/** Reads the providers of the task's extension session at the moment of the call. */
export type ExtensionModelProviderSource = () => readonly ExtensionModelProvider[];

export const NO_EXTENSION_MODEL_PROVIDERS: ExtensionModelProviderSource = () => [];

export function isExtensionModelSelection(selection: Pick<ModelSelection, "providerId"> | undefined): boolean {
  return selection !== undefined && isExtensionModelProviderId(selection.providerId);
}

export function findExtensionModel(
  providers: readonly ExtensionModelProvider[],
  selection: Pick<ModelSelection, "providerId" | "modelId">,
): { provider: ExtensionModelProvider; model: ExtensionModelProvider["models"][number] } | undefined {
  const provider = providers.find((candidate) => candidate.providerId === selection.providerId);
  const model = provider?.models.find((candidate) => candidate.id === selection.modelId);
  return provider && model ? { provider, model } : undefined;
}

/** The selection of an extension model: its single reasoning level is always `default`. */
export function extensionModelSelection(selection: Pick<ModelSelection, "providerId" | "modelId">): ModelSelection {
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    options: { reasoningLevel: EXTENSION_MODEL_REASONING_LEVEL },
  };
}

export function extensionModelNotAvailableError(selection: Pick<ModelSelection, "providerId" | "modelId">): ModelProtocolError {
  return new ModelProtocolError(
    ModelErrorCode.ProviderNotFound,
    `The extension model ${selection.providerId}/${selection.modelId} is not available in this task. ` +
      "Allow its provider in Settings → Extensions and start a new task; tasks keep the extensions they started with.",
  );
}

/**
 * For `setModel`: undefined when the request does not name an extension provider (the Provider
 * Registry decides), the completed selection when the task offers the model, and an error when it
 * names an extension provider the task does not offer.
 */
export function resolveRequestedExtensionModelSelection(
  providers: readonly ExtensionModelProvider[],
  requested: string | ModelSelection,
): ModelSelection | undefined {
  const selection =
    typeof requested === "string" ? parseProviderQualifiedModelSelection(requested) : requested;
  if (!selection || !isExtensionModelProviderId(selection.providerId)) return undefined;
  if (!findExtensionModel(providers, selection)) throw extensionModelNotAvailableError(selection);
  const reasoningLevel = selection.options?.reasoningLevel;
  if (reasoningLevel !== undefined && reasoningLevel !== EXTENSION_MODEL_REASONING_LEVEL) {
    throw new ModelProtocolError(
      ModelErrorCode.InvalidModelRequest,
      `Reasoning effort "${reasoningLevel}" is not supported by ${selection.providerId}/${selection.modelId}`,
    );
  }
  return extensionModelSelection(selection);
}

/** The picker entries of the task's extension models, after the registry's. */
export function listExtensionModelOptions(providers: readonly ExtensionModelProvider[]): OrvletModelOption[] {
  return providers.flatMap((provider) =>
    provider.models.map((model) => toExtensionModelOption(provider, model)),
  );
}

export function getExtensionModelOption(
  providers: readonly ExtensionModelProvider[],
  selection: Pick<ModelSelection, "providerId" | "modelId">,
): OrvletModelOption | undefined {
  const found = findExtensionModel(providers, selection);
  return found ? toExtensionModelOption(found.provider, found.model) : undefined;
}

function toExtensionModelOption(
  provider: ExtensionModelProvider,
  model: ExtensionModelProvider["models"][number],
): OrvletModelOption {
  return {
    ref: { providerId: provider.providerId, modelId: model.id },
    label: model.title,
    providerLabel: provider.title,
    description: `From extension ${provider.extensionId}`,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    reasoning: {
      levels: [{ value: EXTENSION_MODEL_REASONING_LEVEL, label: EXTENSION_MODEL_REASONING_LEVEL }],
      defaultLevel: EXTENSION_MODEL_REASONING_LEVEL,
    },
    properties: {
      inputFormat: {
        supportsText: true,
        supportsImage: model.images,
        supportsVideo: false,
        supportsAudio: false,
        supportsPdf: false,
      },
      outputFormat: { supportsText: true },
    },
  };
}

/**
 * The model factory of a task: an `ext:` selection is built by the task's extension session (or
 * refused when the session does not offer it); every other selection goes to the registry factory.
 */
export function createExtensionAwareModelFactory(
  registryFactory: RuntimeModelFactory,
  providers: ExtensionModelProviderSource,
): RuntimeModelFactory {
  return (target) => {
    const { selection } = target;
    if (!isExtensionModelProviderId(selection.providerId)) return registryFactory(target);
    const found = findExtensionModel(providers(), selection);
    const model = found?.provider.createModel(selection.modelId);
    if (!model) throw extensionModelNotAvailableError(selection);
    return model;
  };
}
