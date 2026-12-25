import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useModelProviders } from "@/hooks/useModelProviders.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { sortModelProvidersForDisplay } from "@/lib/modelProviderOrdering.js";
import {
  getProviderFormApiKeyRequired,
  getProviderFormLabel,
  type ProviderSettingsFormProvider,
} from "@/lib/providerSettingsFormTypes.js";
import {
  addPendingSettingsSectionListener,
  consumePendingSettingsModelProviderTarget,
  type SettingsModelProviderTarget,
} from "@/lib/settingsNavigation.js";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isLocalNetworkHost, type ProviderCatalogRecord } from "@orvlet/provider";
import type { DetectedLocalRuntime } from "@orvlet/services";
import type { ModelProviderNavGroup } from "./model-provider-section/constants.js";
import { DefaultModelsSection } from "./model-provider-section/DefaultModelsSection.js";
import type { FolderModelsWorkspace } from "./model-provider-section/ScopedModelsSettings.js";
import { InlineEditableProviderCard } from "./model-provider-section/InlineEditableProviderCard.js";
import { ProviderHealthPanel } from "./model-provider-section/ProviderHealthPanel.js";
import { LocalInferenceDiscoveryCard } from "./model-provider-section/LocalInferenceDiscoveryCard.js";
import type { ProviderEndpointPoolCandidate } from "./model-provider-section/ProviderEndpointPoolSection-v153Row1226.js";
import type { LocalInferenceEndpointCandidate } from "@orvlet/shared/local-inference-discovery";
import { ProviderTemplatePicker } from "./model-provider-section/ProviderTemplatePicker.js";
import { providerCatalogCreateInput } from "./model-provider-section/ProviderCatalogFileDialog.js";
import { ModelProviderSectionLayout } from "./model-provider-section/SectionLayout.js";
import { AgentProfileProviderSetup } from "./model-provider-section/AgentProfileProviderSetup.js";
import { TextGeneratorSettingsSection } from "./TextGeneratorSettingsSection.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useResolvedRemoteWorkspaceSessionId } from "@/hooks/useResolvedRemoteWorkspaceSessionId.js";
import { useCommandSandboxSettings } from "@/hooks/useCommandSandboxSettings.js";
import { providerManagedBlockedReason } from "@/lib/providerManagedPolicy.js";
import { detectedRuntimeProviderName } from "@/settings/local-models/localModelsShared.js";
export {
  fuzzyMatch,
  handleEndpointSuggestionPopoverOpenAutoFocus,
  resolveEndpointSuggestionOpenRequest,
} from "./model-provider-section/utils.js";

/** Local provider settings never restore a product account or query an entitlement. */
export function ModelProviderSection({
  workspacePath = "",
  connectivityWorkspacePath,
  connectivityWorkspaceRequired = false,
  pendingModelProviderTarget,
  onConsumePendingModelProviderTarget,
  folderModelsWorkspace,
}: {
  /** The active project for folder models (specs/scoped-models.md). */
  folderModelsWorkspace?: FolderModelsWorkspace;
  workspacePath?: string;
  connectivityWorkspacePath?: string;
  connectivityWorkspaceRequired?: boolean;
  pendingModelProviderTarget?: SettingsModelProviderTarget;
  onConsumePendingModelProviderTarget?: () => void;
} = {}) {
  const { intl, locale } = useOrvletIntl();
  const profileServices = useWorkspaceServices(workspacePath, undefined, folderModelsWorkspace?.workspaceIdentity);
  const profileRemoteSessionId = useResolvedRemoteWorkspaceSessionId(workspacePath, undefined, folderModelsWorkspace?.workspaceIdentity) ?? undefined;
  const confirm = useConfirmDialog();
  const providers = useModelProviders({
    workspacePath,
    connectivityWorkspacePath,
    connectivityWorkspaceRequired,
    connectivityUnavailableMessage: "Open a local workspace before testing a model connection.",
  });
  // The administrator's allowedProviders list (specs/managed-policy.md); the same file drives
  // the command sandbox card, so one read serves both. Undefined keeps every provider.
  const sandboxSettings = useCommandSandboxSettings({ workspacePath });
  const managedRequirements = sandboxSettings.view?.managedRequirements ?? null;
  const [selectedId, setSelectedId] = useState<string | null>(
    () => consumePendingSettingsModelProviderTarget()?.providerId ?? null,
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  // A provider just created for a local runtime opens straight into its model list.
  const [autoDiscoverProviderId, setAutoDiscoverProviderId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const localProviders = useMemo(
    () =>
      sortModelProvidersForDisplay(providers.modelProviders, providers.displayOrder).filter(
        (provider) => !provider.config.group || provider.config.group === "standard-personal",
      ),
    [providers.modelProviders, providers.displayOrder],
  );
  const selected =
    localProviders.find((provider) => provider.providerId === selectedId) ??
    localProviders[0] ??
    null;
  const groups: ModelProviderNavGroup[] = [
    {
      id: "custom",
      title: "Your model providers",
      items: localProviders.map((provider) => ({
        key: provider.providerId,
        type: "custom",
        label: getProviderFormLabel(provider),
        provider,
        statusActive: provider.enabled && provider.executable,
      })),
    },
  ];
  const applyTarget = useCallback((target?: SettingsModelProviderTarget) => {
    if (!target?.providerId) return;
    if (target.providerId === "__add__") {
      setPickerOpen(true);
      return;
    }
    setSelectedId(target.providerId);
    setPickerOpen(false);
  }, []);
  useEffect(() => {
    if (!pendingModelProviderTarget) return;
    applyTarget(pendingModelProviderTarget);
    onConsumePendingModelProviderTarget?.();
  }, [pendingModelProviderTarget, applyTarget, onConsumePendingModelProviderTarget]);
  useEffect(
    () =>
      addPendingSettingsSectionListener((section, detail) => {
        if (section === "modelProvider" && detail?.modelProviderId)
          applyTarget({ providerId: detail.modelProviderId });
      }),
    [applyTarget],
  );
  const isLocalTemplateId = (templateId: string | undefined) => {
    const template = providers.providerTemplates.find(
      (candidate) => candidate.templateId === templateId,
    );
    // A runtime that always needs a key cannot list models until one is saved.
    if (template && getProviderFormApiKeyRequired(template)) return false;
    const baseUrl = template?.config.api?.baseUrl;
    if (!baseUrl) return false;
    try {
      return isLocalNetworkHost(new URL(baseUrl).hostname);
    } catch {
      return false;
    }
  };
  const create = async (input: { templateId?: string; providerName?: string }) => {
    setCreating(true);
    try {
      const created = await providers.createPersonalProvider({
        ...input,
        locale,
      });
      setSelectedId(created.providerId);
      setAutoDiscoverProviderId(isLocalTemplateId(input.templateId) ? created.providerId : null);
      setPickerOpen(false);
    } finally {
      setCreating(false);
    }
  };
  const createFromDetected = async (runtime: DetectedLocalRuntime) => {
    setCreating(true);
    try {
      const templateBaseUrl = providers.providerTemplates.find(
        (template) => template.templateId === runtime.templateId,
      )?.config.api?.baseUrl;
      const providerName = detectedRuntimeProviderName(runtime, templateBaseUrl);
      const created = await providers.createPersonalProvider({
        templateId: runtime.templateId,
        ...(providerName ? { providerName } : {}),
        locale,
      });
      if (templateBaseUrl !== runtime.baseUrl) {
        await providers.setProviderBaseUrl(created.providerId, runtime.baseUrl);
      }
      setSelectedId(created.providerId);
      setAutoDiscoverProviderId(runtime.requiresApiKey ? null : created.providerId);
      setPickerOpen(false);
    } finally {
      setCreating(false);
    }
  };
  // A record from a catalog file the user chose becomes one custom provider in a single update
  // (specs/custom-model-catalog.md, "Add a provider from a catalog file"). No key, no network.
  const createFromCatalog = async (record: ProviderCatalogRecord) => {
    setCreating(true);
    try {
      const created = await providers.createPersonalProvider(
        providerCatalogCreateInput(record, locale),
      );
      setSelectedId(created.providerId);
      setAutoDiscoverProviderId(null);
      setPickerOpen(false);
    } finally {
      setCreating(false);
    }
  };
  // Discovery → Add (specs/ollama-endpoint-pools.md): a provider for the announced endpoint, its
  // model list opened for the user to confirm, and the key left to the normal provider editor.
  const addDiscoveredEndpoint = async (candidate: LocalInferenceEndpointCandidate) => {
    setCreating(true);
    try {
      const templateId = candidate.kind === "ollama" ? "ollama" : "local-openai-compatible";
      const created = await providers.createPersonalProvider({
        templateId,
        providerName: candidate.displayName,
        locale,
      });
      await providers.setProviderBaseUrl(created.providerId, candidate.baseUrl);
      setSelectedId(created.providerId);
      setAutoDiscoverProviderId(candidate.requiresKey ? null : created.providerId);
      setPickerOpen(false);
    } finally {
      setCreating(false);
    }
  };
  // Every saved provider's identity, endpoint and model ids; the pool editor keeps only local
  // providers with the same API format and a shared model id (specs/ollama-endpoint-pools.md).
  const endpointPoolCandidates = useMemo<readonly ProviderEndpointPoolCandidate[]>(
    () =>
      localProviders.map((provider) => ({
        providerId: provider.providerId,
        displayName: getProviderFormLabel(provider),
        baseUrl: provider.config.api?.baseUrl ?? null,
        apiType: provider.config.api?.type ?? null,
        modelIds: provider.models.filter((model) => model.executable).map((model) => model.modelId),
      })),
    [localProviders],
  );
  const remove = async (provider: ProviderSettingsFormProvider) => {
    const accepted = await confirm({
      title: intl.formatMessage(
        { id: "settings.modelProvider.deleteConfirmTitle" },
        { name: getProviderFormLabel(provider) },
      ),
      description: intl.formatMessage({
        id: "settings.modelProvider.deleteConfirmDescription",
      }),
      confirmLabel: intl.formatMessage({
        id: "settings.modelProvider.deleteConfirmAction",
      }),
      cancelLabel: intl.formatMessage({ id: "common.cancel" }),
    });
    if (!accepted) return;
    setActionError(null);
    try {
      await providers.deleteProvider(provider.providerId);
      setSelectedId(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Unable to delete this provider.");
    }
  };
  const profileSetup = workspacePath ? <AgentProfileProviderSetup key={`${folderModelsWorkspace?.workspaceIdentity?.trim() || workspacePath}:${profileRemoteSessionId ?? "local"}`}
    settingsService={profileServices.providerSettingsService} sessionService={profileServices.orvletSessionService}
    workspace={{ workspacePath, workspaceIdentity: folderModelsWorkspace?.workspaceIdentity, remoteSessionId: profileRemoteSessionId }} /> : null;
  if (providers.loadError)
    return (
      <div className="space-y-3">
        <p role="alert">{providers.loadError.message}</p>
        <Button onClick={providers.reload}>Retry</Button>
        {profileSetup}
      </div>
    );
  const showPicker = pickerOpen || (!selected && !providers.loading);
  if (showPicker) {
    return (
      <div className="space-y-6">
        <ProviderTemplatePicker
          templates={providers.providerTemplates}
          creating={creating}
          onBack={() => setPickerOpen(false)}
          onCreateFromTemplate={(templateId) => create({ templateId })}
          onCreateCustom={(providerName) => create({ providerName })}
          onCreateFromDetected={createFromDetected}
          onCreateFromCatalog={createFromCatalog}
        />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      <ModelProviderSectionLayout
        refreshLabel="Refresh"
        loadingLabel="Loading"
        presetLoading={false}
        customLoading={providers.loading || providers.refreshing}
        addProviderLabel="Add provider"
        onAddProvider={() => setPickerOpen(true)}
        navigationGroups={groups}
        selectedNodeKey={selected?.providerId ?? null}
        onSelectNavItem={(item) => {
          if (item.type === "custom") {
            setSelectedId(item.provider.providerId);
            setPickerOpen(false);
            setActionError(null);
          }
        }}
        reorderableProviderIds={providers.reorderableProviderIds}
        onReorderProviderIds={(providerIds) => providers.saveDisplayOrder({ providerIds })}
      >
        {actionError ? (
          <p role="alert" className="mb-3 text-ui-base text-destructive">
            {actionError}
          </p>
        ) : null}
        {selected ? (
          <InlineEditableProviderCard
            key={selected.providerId}
            provider={selected}
            settingsRevision={providers.providerSettingsView?.revision}
            onSave={async (provider) => {
              await providers.saveProvider(provider);
            }}
            onAddPersonalModel={providers.addPersonalModel}
            onAddDiscoveredModels={providers.addDiscoveredModels}
            openModelDiscoveryOnMount={autoDiscoverProviderId === selected.providerId}
            onSavePersonalModelDraft={providers.savePersonalModelDraft}
            onApplyProviderModelMetadata={async (providerId, entries, basedOnRevision) => {
              await providers.applyProviderModelMetadata({
                providerId,
                entries,
                basedOnRevision,
              });
            }}
            onSetPersonalModelEnabled={providers.setPersonalModelEnabled}
            onDeletePersonalModel={providers.deletePersonalModel}
            onDelete={() => remove(selected)}
            onTestModel={providers.testModelConnectivity}
            onReorderModelIds={(modelIds) =>
              providers.reorderProviderModels(selected.providerId, modelIds)
            }
            nameEditable
            endpointPoolCandidates={endpointPoolCandidates}
            blockedReason={providerManagedBlockedReason(managedRequirements, selected.providerId)}
          />
        ) : (
          <p className="text-ui-base">Loading local provider settings…</p>
        )}
        <div className="mt-6 space-y-6">
          <ProviderHealthPanel workspacePath={workspacePath} />
          <LocalInferenceDiscoveryCard
            onAdd={addDiscoveredEndpoint}
            addedBaseUrls={localProviders.map((provider) => provider.config.api?.baseUrl ?? "")}
          />
        </div>
      </ModelProviderSectionLayout>
      <DefaultModelsSection
        {...(folderModelsWorkspace ? { folderModelsWorkspace } : {})}
      />
      <TextGeneratorSettingsSection />
      {/* A niche action for isolated profile tasks, so it sits after the everyday provider settings. */}
      {profileSetup}
    </div>
  );
}
