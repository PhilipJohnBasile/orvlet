// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local-AI loop orchestrators shared across Studio, Model Library and Local Models
 * (specs/studio.md, "Direct handoff to chat"; specs/orvlet-engine.md, "Use in chat").
 *
 * All side effects flow through `IProviderSettingsService` ports; no runtime, repository, or
 * synchronous I/O is imported here.
 */
import {
  ORVLET_ENGINE_TEMPLATE_ID,
  type OrvletEngineModel,
  type OrvletEngineSupervisorState,
  type TrainingJob,
  type TrainingStateView,
} from "@orvlet/shared";
import type { OrvletEngineLoadOptions } from "@orvlet/shared/orvlet-engine-runtime";
import type {
  ModelId,
  ProviderConfigObject,
  ProviderId,
  ProviderTemplateId,
  ProviderTemplateLocale,
} from "@orvlet/provider";
import type {
  IProviderSettingsService,
  LocalRuntimeModel,
  LocalRuntimeStatus,
  ProviderSettingsProviderView,
  ProviderSettingsView,
} from "@orvlet/services";
import { detectedRuntimeProviderName, runtimeManagement, sameServer } from "@/settings/local-models/localModelsShared.js";
import {
  discoveredModelFromOrvletEngineModel,
  resolveStudioJobActivationTarget,
  type StudioJobActivationTarget,
} from "@/lib/studioJobActivation.js";

export {
  discoveredModelFromOrvletEngineModel,
  resolveStudioJobActivationTarget,
  type StudioJobActivationTarget,
};

/** Minimal slice of `IProviderSettingsService` needed by the local-AI handoff flows. */
export type LocalModelHandoffService = Pick<
  IProviderSettingsService,
  | "getView"
  | "createPersonalProvider"
  | "savePersonalProviderOverlay"
  | "addDiscoveredModels"
  | "addPersonalModel"
  | "setPersonalModelEnabled"
  | "getOrvletEngineState"
  | "listOrvletEngineModels"
  | "loadOrvletEngineModel"
  | "loadLocalModel"
>;

function stripMembershipFields(config: ProviderConfigObject | undefined): ProviderConfigObject {
  if (!config) return {};
  const { builtinModelIds: _b, personalModelIds: _p, ...rest } = config as ProviderConfigObject & {
    builtinModelIds?: unknown;
    personalModelIds?: unknown;
  };
  return structuredClone(rest) as ProviderConfigObject;
}

function findMatchingEngineProvider(
  providers: readonly ProviderSettingsProviderView[],
): ProviderSettingsProviderView | undefined {
  return (
    providers.find((provider) => provider.templateId === ORVLET_ENGINE_TEMPLATE_ID && provider.enabled) ??
    providers.find((provider) => provider.templateId === ORVLET_ENGINE_TEMPLATE_ID)
  );
}

function findMatchingLocalRuntimeProvider(
  providers: readonly ProviderSettingsProviderView[],
  runtime: Pick<LocalRuntimeStatus, "baseUrl" | "templateId">,
): ProviderSettingsProviderView | undefined {
  const matches = (provider: ProviderSettingsProviderView) =>
    runtime.templateId === "apple-foundation-models"
      ? provider.templateId === "apple-foundation-models"
      : sameServer(provider.effectiveConfig.api?.baseUrl, runtime.baseUrl);
  return providers.find((provider) => provider.enabled && matches(provider)) ?? providers.find(matches);
}

export interface ProviderModelReadyResult {
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly view: ProviderSettingsView;
}

function needsEngineDiscoveryRefresh(
  modelEntry: ProviderSettingsProviderView["models"][number],
  discovered: ReturnType<typeof discoveredModelFromOrvletEngineModel>,
): boolean {
  const effective = modelEntry.effectiveConfig as
    | {
        optionSpecs?: { reasoningLevel?: { values?: readonly string[] } };
        properties?: { contextWindow?: unknown; supportsToolCall?: unknown };
      }
    | undefined;
  const reasoningValues = effective?.optionSpecs?.reasoningLevel?.values;
  if (
    discovered.supportsReasoning === true &&
    Array.isArray(reasoningValues) &&
    reasoningValues.length === 1 &&
    reasoningValues[0] === "default"
  ) {
    return true;
  }
  if (
    discovered.supportsToolCall !== undefined &&
    effective?.properties?.supportsToolCall === undefined &&
    effective?.properties !== undefined
  ) {
    return true;
  }
  const configuredWindow = effective?.properties?.contextWindow;
  if (
    typeof discovered.contextWindow === "number" &&
    typeof configuredWindow === "number" &&
    discovered.contextWindow < configuredWindow
  ) {
    return true;
  }
  return false;
}

/** Ensures an enabled Orvlet Engine provider exists and lists `modelId` as enabled. */
export async function ensureOrvletEngineProviderModelReady(params: {
  service: Pick<
    LocalModelHandoffService,
    | "getView"
    | "createPersonalProvider"
    | "savePersonalProviderOverlay"
    | "addDiscoveredModels"
    | "addPersonalModel"
    | "setPersonalModelEnabled"
  > &
    Partial<Pick<LocalModelHandoffService, "listOrvletEngineModels">>;
  modelId: string;
  engineModel?: OrvletEngineModel;
  loaded?: { readonly id: string; readonly contextTokens: number };
  locale?: ProviderTemplateLocale;
}): Promise<ProviderModelReadyResult> {
  const { service, modelId, engineModel, loaded, locale } = params;
  let view = await service.getView();
  let provider = findMatchingEngineProvider(view.providers);
  let providerId: ProviderId;

  if (!provider) {
    const created = await service.createPersonalProvider({
      templateId: ORVLET_ENGINE_TEMPLATE_ID as ProviderTemplateId,
      ...(locale ? { locale } : {}),
    });
    providerId = created.providerId;
    view = created.view;
    provider = view.providers.find((candidate) => candidate.providerId === providerId);
  } else {
    providerId = provider.providerId;
    if (!provider.enabled) {
      view = await service.savePersonalProviderOverlay(
        providerId,
        stripMembershipFields(provider.personalConfig),
        { enabled: true },
      );
      provider = view.providers.find((candidate) => candidate.providerId === providerId);
    }
  }

  let resolvedEngineModel = engineModel;
  let modelEntry = provider?.models.find((candidate) => candidate.modelId === modelId);
  if (!resolvedEngineModel && service.listOrvletEngineModels) {
    const listed = await service.listOrvletEngineModels(false).catch(() => undefined);
    resolvedEngineModel = listed?.find(
      (candidate) => candidate.id === modelId && candidate.kind === "chat",
    );
  }
  const discovered = resolvedEngineModel
    ? discoveredModelFromOrvletEngineModel(resolvedEngineModel, loaded)
    : undefined;

  if (!modelEntry) {
    view = discovered
      ? await service.addDiscoveredModels(providerId, "orvlet-engine", [discovered])
      : await service.addPersonalModel(providerId, modelId as ModelId, {}, true);
    provider = view.providers.find((candidate) => candidate.providerId === providerId);
    modelEntry = provider?.models.find((candidate) => candidate.modelId === modelId);
  } else if (discovered && needsEngineDiscoveryRefresh(modelEntry, discovered)) {
    view = await service.addDiscoveredModels(providerId, "orvlet-engine", [discovered]);
    provider = view.providers.find((candidate) => candidate.providerId === providerId);
    modelEntry = provider?.models.find((candidate) => candidate.modelId === modelId);
  }

  if (modelEntry && !modelEntry.enabled) {
    view = await service.setPersonalModelEnabled(providerId, modelId as ModelId, true);
  }

  return { providerId, modelId, view };
}

/** Ensures a matching local runtime provider exists, is enabled, and lists `model.modelId` as enabled. */
export async function ensureLocalRuntimeProviderModelReady(params: {
  service: Pick<
    LocalModelHandoffService,
    | "getView"
    | "createPersonalProvider"
    | "savePersonalProviderOverlay"
    | "addDiscoveredModels"
    | "setPersonalModelEnabled"
  >;
  runtime: LocalRuntimeStatus;
  model: LocalRuntimeModel;
  locale?: ProviderTemplateLocale;
}): Promise<ProviderModelReadyResult> {
  const { service, runtime, model, locale } = params;
  let view = await service.getView();
  let provider = findMatchingLocalRuntimeProvider(view.providers, runtime);
  let providerId: ProviderId;

  if (!provider) {
    if (runtime.requiresApiKey) {
      throw new Error(
        `${runtime.name} requires an API key before it can be used in chat. Add it as a provider first.`,
      );
    }
    const templateBaseUrl = view.providerTemplates.find(
      (template) => template.templateId === runtime.templateId,
    )?.config.api?.baseUrl;
    const providerName = detectedRuntimeProviderName(runtime, templateBaseUrl);
    const created = await service.createPersonalProvider({
      templateId: runtime.templateId as ProviderTemplateId,
      ...(providerName ? { providerName } : {}),
      ...(locale ? { locale } : {}),
    });
    providerId = created.providerId;
    view = created.view;
    if (runtime.templateId !== "apple-foundation-models" && templateBaseUrl !== runtime.baseUrl) {
      view = await service.savePersonalProviderOverlay(providerId, {
        group: "standard-personal",
        api: { baseUrl: runtime.baseUrl },
      });
    }
    provider = view.providers.find((candidate) => candidate.providerId === providerId);
  } else {
    providerId = provider.providerId;
    if (!provider.enabled) {
      view = await service.savePersonalProviderOverlay(
        providerId,
        stripMembershipFields(provider.personalConfig),
        { enabled: true },
      );
      provider = view.providers.find((candidate) => candidate.providerId === providerId);
    }
  }

  let modelEntry = provider?.models.find((candidate) => candidate.modelId === model.modelId);
  if (!modelEntry) {
    view = await service.addDiscoveredModels(providerId, runtime.runtime, [model]);
    provider = view.providers.find((candidate) => candidate.providerId === providerId);
    modelEntry = provider?.models.find((candidate) => candidate.modelId === model.modelId);
  }

  if (modelEntry && !modelEntry.enabled) {
    view = await service.setPersonalModelEnabled(providerId, model.modelId as ModelId, true);
  }

  return { providerId, modelId: model.modelId, view };
}

export interface EngineChatActivationResult {
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly engineState: OrvletEngineSupervisorState;
}

/** Loads an Orvlet Engine chat model (if not already resident with the requested adapter) and ensures provider readiness. */
export async function activateOrvletEngineModelForChat(params: {
  service: Pick<
    LocalModelHandoffService,
    | "getView"
    | "createPersonalProvider"
    | "savePersonalProviderOverlay"
    | "addDiscoveredModels"
    | "addPersonalModel"
    | "setPersonalModelEnabled"
    | "getOrvletEngineState"
    | "loadOrvletEngineModel"
  >;
  modelId: string;
  engineModel?: OrvletEngineModel;
  currentEngineState?: OrvletEngineSupervisorState;
  contextTokens?: number;
  loadOptions?: OrvletEngineLoadOptions;
  locale?: ProviderTemplateLocale;
}): Promise<EngineChatActivationResult> {
  const { service, modelId, engineModel, currentEngineState, contextTokens, loadOptions, locale } = params;
  const requestedAdapter = loadOptions?.adapter?.trim() || undefined;
  const currentState = currentEngineState ?? (await service.getOrvletEngineState().catch(() => undefined));
  const currentLoaded = currentState?.process === "running" ? currentState.status?.model : undefined;
  const alreadyLoadedAsRequested =
    currentLoaded?.id === modelId &&
    (currentLoaded.adapter?.trim() || undefined) === requestedAdapter &&
    contextTokens === undefined &&
    !loadOptions;

  const engineState =
    alreadyLoadedAsRequested && currentState
      ? currentState
      : await service.loadOrvletEngineModel(modelId, contextTokens, loadOptions);

  if (engineState.process === "unavailable" || engineState.process === "failed") {
    throw new Error(engineState.detail || "Orvlet Engine could not load the selected model.");
  }

  const loadedSummary = engineState.status?.model
    ? { id: engineState.status.model.id, contextTokens: engineState.status.model.contextTokens }
    : undefined;

  const ready = await ensureOrvletEngineProviderModelReady({
    service,
    modelId,
    ...(engineModel ? { engineModel } : {}),
    ...(loadedSummary ? { loaded: loadedSummary } : {}),
    ...(locale ? { locale } : {}),
  });

  return { providerId: ready.providerId, modelId: ready.modelId, engineState };
}

/** Loads a local runtime chat model when supported and not yet resident, and ensures provider readiness. */
export async function activateLocalRuntimeModelForChat(params: {
  service: Pick<
    LocalModelHandoffService,
    | "getView"
    | "createPersonalProvider"
    | "savePersonalProviderOverlay"
    | "addDiscoveredModels"
    | "setPersonalModelEnabled"
    | "loadLocalModel"
  >;
  runtime: LocalRuntimeStatus;
  model: LocalRuntimeModel;
  locale?: ProviderTemplateLocale;
}): Promise<{ readonly providerId: ProviderId; readonly modelId: string }> {
  const { service, runtime, model, locale } = params;
  if (model.kind !== "chat") {
    throw new Error(`${model.modelId} is not a chat model.`);
  }
  if (!model.loaded && runtimeManagement(runtime).load) {
    await service.loadLocalModel({
      baseUrl: runtime.baseUrl,
      model: model.modelId,
      runtime: runtime.runtime,
    });
  }
  const ready = await ensureLocalRuntimeProviderModelReady({
    service,
    runtime,
    model,
    ...(locale ? { locale } : {}),
  });
  return { providerId: ready.providerId, modelId: ready.modelId };
}

export interface StudioJobChatActivationResult {
  readonly providerId: ProviderId;
  readonly modelId: string;
  readonly displayLabel: string;
  readonly adapterId?: string;
  readonly engineState: OrvletEngineSupervisorState;
}

/** End-to-end activation for Studio's `Use it` CTA: resolves the run output, loads it, and ensures provider readiness. */
export async function activateStudioJobForChat(params: {
  service: LocalModelHandoffService;
  job: TrainingJob;
  state: Pick<TrainingStateView, "adapters">;
  locale?: ProviderTemplateLocale;
}): Promise<StudioJobChatActivationResult> {
  const { service, job, state, locale } = params;
  const engineModels = await service.listOrvletEngineModels(true);
  const target = resolveStudioJobActivationTarget(job, state, engineModels);

  if (target.kind === "unsupported") {
    throw new Error(target.reason);
  }

  if (target.kind === "adapter") {
    const baseEngineModel = engineModels.find(
      (candidate) => candidate.id === target.baseModelId && candidate.kind === "chat",
    );
    const activated = await activateOrvletEngineModelForChat({
      service,
      modelId: target.baseModelId,
      ...(baseEngineModel ? { engineModel: baseEngineModel } : {}),
      loadOptions: { adapter: target.adapterId },
      ...(locale ? { locale } : {}),
    });
    return {
      providerId: activated.providerId,
      modelId: activated.modelId,
      displayLabel: target.displayLabel,
      adapterId: target.adapterId,
      engineState: activated.engineState,
    };
  }

  const activated = await activateOrvletEngineModelForChat({
    service,
    modelId: target.model.id,
    engineModel: target.model,
    ...(locale ? { locale } : {}),
  });
  return {
    providerId: activated.providerId,
    modelId: activated.modelId,
    displayLabel: target.displayLabel,
    engineState: activated.engineState,
  };
}
