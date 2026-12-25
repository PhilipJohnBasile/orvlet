/* oxlint-disable eslint(max-lines) -- The provider card simultaneously carries the name, connection, authentication, model, and image editing; at this stage, keep it as a single component and split it by form field later. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { DiscoveredModel, DiscoveredRuntimeKind } from "@orvlet/services";
import {
  getProviderFormApiKey,
  getProviderFormApiKeyHint,
  getProviderFormApiKeyRequired,
  getProviderFormHasApiKey,
  getProviderFormLabel,
  type ProviderSettingsFormProvider,
  type ProviderSettingsFormModel,
} from "@/lib/providerSettingsFormTypes.js";
import type { ModelConnectivityResult } from "@orvlet/shared";
import {
  isApiKeyAccess,
  type ProviderApiType,
  type ProviderModelMetadataEntry,
  type SavePersonalModelDraftInput,
} from "@orvlet/provider";
import { logger } from "@/logger.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Switch } from "@/components/ui/switch.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { isImeComposingKeyEvent } from "@/lib/imeComposition.js";
import {
  resolvePendingProviderDraftSave,
  shouldClearProviderCredentialDraft,
  type ProviderDraftValues,
} from "./ProviderDraftSave.js";
import {
  ProviderApiKeySection,
  ProviderCardHeader,
  ProviderConnectionSection,
  ProviderModelsSection,
} from "./ProviderCardSections.js";
import { resolveModelProviderDisplayName } from "./constants.js";
import {
  ProviderAdvancedSection,
  withProviderApiPatch,
  type ProviderApiPatch,
} from "./ProviderAdvancedSection.js";
import { ProviderPrivacyFilterSection } from "./ProviderPrivacyFilterSection.js";
import {
  ProviderAccountsSection,
  withProviderAccountsPatch,
  type ProviderAccountsPatch,
} from "./ProviderAccountsSection.js";
import {
  ProviderKeyPoolSection,
  withProviderAccessPatch,
  type ProviderAccessPatch,
} from "./ProviderKeyPoolSection.js";
import { ProviderCredentialSourceSection } from "./ProviderCredentialSourceSection.js";
import { useProviderDetailFeedback } from "./ProviderDetailFeedback.js";
import { useIdleTrigger } from "./useIdleTrigger.js";
import { useOptimisticReorder } from "./useOptimisticReorder.js";
import { isLocalNetworkBaseUrl } from "@/lib/localNetworkBaseUrl.js";
import { OllamaCloudAccountSection } from "./OllamaCloudAccountSection-v153-row-625.js";
import {
  ProviderEndpointPoolSection,
  type ProviderEndpointPoolCandidate,
} from "./ProviderEndpointPoolSection-v153Row1226.js";
import { ProviderEndpointCanarySection } from "./ProviderEndpointCanarySection.js";

type ProviderNameEditKeyAction = "commit" | "cancel";
type ProviderDraftCleanupAction = "commit" | "skip-delete";
interface ProviderSaveNotificationTarget {
  modelId?: string;
  operation?: "delete";
  /** The display window is re-tested against the original draft and does not allow external notifications to be sent again from the edit transaction. */
  draftOwnsRetry?: boolean;
}

function shouldApplyProviderSaveCompletion(
  currentRevision: number,
  completedRevision: number,
): boolean {
  return currentRevision === completedRevision;
}

function resolveProviderDraftCleanupAction({
  deleteRequested,
}: {
  deleteRequested: boolean;
}): ProviderDraftCleanupAction {
  return deleteRequested ? "skip-delete" : "commit";
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function runProviderDeleteWithDraftCleanupGuard({
  deleteRequestedRef,
  onDelete,
}: {
  deleteRequestedRef: { current: boolean };
  onDelete?: () => void | Promise<void>;
}) {
  if (!onDelete) {
    return;
  }

  deleteRequestedRef.current = true;
  try {
    const result = onDelete();
    if (isPromiseLike(result)) {
      void Promise.resolve(result)
        .catch(() => undefined)
        .finally(() => {
          deleteRequestedRef.current = false;
        });
      return;
    }
  } catch (error) {
    deleteRequestedRef.current = false;
    throw error;
  }

  deleteRequestedRef.current = false;
}

function resolveProviderNameEditKeyAction(event: {
  key: string;
  compositionActive?: boolean;
  isComposing?: boolean;
  nativeEvent?: { isComposing?: boolean };
}): ProviderNameEditKeyAction | null {
  // Chinese input method: Enter confirms the candidate composition stage.
  // On some platforms, the keydown flag first resets to false and then reads the local composition state,
  // Avoid an early blur interrupting candidate submission, which would leave the original wordpress key in the name.
  if (isImeComposingKeyEvent(event)) {
    return null;
  }

  if (event.key === "Enter") {
    return "commit";
  }

  if (event.key === "Escape") {
    return "cancel";
  }

  return null;
}

function resolveVisibleProviderModelsForEdit(
  provider: ProviderSettingsFormProvider,
): ProviderSettingsFormModel[] {
  return provider.models.map((model) => structuredClone(model));
}

function projectModelsToOrder(
  models: readonly ProviderSettingsFormModel[],
  modelIds: readonly string[],
): ProviderSettingsFormModel[] {
  const byId = new Map(models.map((model) => [model.modelId, model]));
  const ordered = modelIds.flatMap((modelId) => {
    const model = byId.get(modelId);
    return model ? [model] : [];
  });
  const orderedIds = new Set(ordered.map((model) => model.modelId));
  return [...ordered, ...models.filter((model) => !orderedIds.has(model.modelId))];
}

export function InlineEditableProviderCard({
  provider,
  onSave,
  onAddPersonalModel,
  onAddDiscoveredModels,
  openModelDiscoveryOnMount,
  onSavePersonalModelDraft,
  onApplyProviderModelMetadata,
  onSetPersonalModelEnabled,
  onDeletePersonalModel,
  onDelete,
  onTestModel,
  onReorderModelIds,
  readOnlyEndpoints,
  presetApiKeyUrl,
  onOpenPresetApiKey,
  statusSection,
  nameEditable,
  headerVisible = true,
  headerActionsVisible,
  settingsRevision,
  endpointPoolCandidates,
  blockedReason,
}: {
  provider: ProviderSettingsFormProvider;
  /** Every saved provider, for the local endpoint pool editor (specs/ollama-endpoint-pools.md). */
  endpointPoolCandidates?: readonly ProviderEndpointPoolCandidate[];
  onSave: (config: ProviderSettingsFormProvider) => void | Promise<void>;
  onAddPersonalModel?: (
    providerId: string,
    modelId: string,
    config: ProviderSettingsFormModel["personalConfig"],
    useRecommendedConfig?: boolean,
  ) => Promise<unknown>;
  onAddDiscoveredModels?: (
    providerId: string,
    runtime: DiscoveredRuntimeKind,
    models: readonly DiscoveredModel[],
  ) => Promise<unknown>;
  openModelDiscoveryOnMount?: boolean;
  onSavePersonalModelDraft?: (input: SavePersonalModelDraftInput) => Promise<unknown>;
  onApplyProviderModelMetadata?: (
    providerId: string,
    entries: readonly ProviderModelMetadataEntry[],
    basedOnRevision: number,
  ) => Promise<unknown>;
  onSetPersonalModelEnabled?: (
    providerId: string,
    modelId: string,
    enabled: boolean,
  ) => Promise<unknown>;
  onDeletePersonalModel?: (providerId: string, modelId: string) => Promise<unknown>;
  onDelete?: () => void | Promise<void>;
  onTestModel?: (providerId: string, modelId: string) => Promise<ModelConnectivityResult>;
  onReorderModelIds?: (modelIds: string[]) => Promise<void>;
  readOnlyEndpoints?: boolean;
  presetApiKeyUrl?: string;
  onOpenPresetApiKey?: () => void;
  statusSection?: ReactNode;
  nameEditable?: boolean;
  headerVisible?: boolean;
  headerActionsVisible?: boolean;
  settingsRevision?: number;
  /** When the administrator's allowedProviders list blocks this provider (specs/managed-policy.md). */
  blockedReason?: string;
}) {
  const { intl } = useOrvletIntl();
  const { dismissFeedback, showFeedback } = useProviderDetailFeedback();
  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState(getProviderFormLabel(provider));
  const [apiFormat, setApiFormat] = useState<ProviderApiType>(
    provider.config.api?.type ?? "anthropic-messages",
  );
  const [baseUrlValue, setBaseUrlValue] = useState(provider.config.api?.baseUrl ?? "");
  const [apiKeyValue, setApiKeyValue] = useState(getProviderFormApiKey(provider));
  const [apiKeyVisible, setApiKeyVisible] = useState(false);
  const [savingEnabled, setSavingEnabled] = useState(false);
  const authoritativeModels = useMemo(
    () => resolveVisibleProviderModelsForEdit(provider),
    [provider],
  );
  const authoritativeModelIds = useMemo(
    () => authoritativeModels.map((model) => model.modelId),
    [authoritativeModels],
  );
  const reorderModelIdsTargetRef = useRef(onReorderModelIds);
  reorderModelIdsTargetRef.current = onReorderModelIds;
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const nameCompositionActiveRef = useRef(false);
  const nameEditProviderIdRef = useRef<string | null>(null);
  const technicalInputCompositionActiveRef = useRef(false);
  const deleteRequestedRef = useRef(false);
  const selfSaveRequestedRef = useRef(false);
  const providerIdRef = useRef(provider.providerId);
  const dirtyProviderFieldsRef = useRef(new Set<keyof ProviderDraftValues>());
  const draftRevisionRef = useRef(0);
  const credentialDraftRevisionRef = useRef(0);
  const lastSubmittedDraftSignatureRef = useRef<string | null>(null);
  const providerDisplayName = resolveModelProviderDisplayName(provider);
  const saveNotificationRef = useRef({
    providerId: provider.providerId,
    providerDisplayName,
    formatMessage: intl.formatMessage,
    dismissFeedback,
    showFeedback,
  });
  saveNotificationRef.current = {
    providerId: provider.providerId,
    providerDisplayName,
    formatMessage: intl.formatMessage,
    dismissFeedback,
    showFeedback,
  };
  const draftRef = useRef<ProviderDraftValues>({
    nameValue: getProviderFormLabel(provider),
    apiFormat: provider.config.api?.type ?? "anthropic-messages",
    baseUrlValue: provider.config.api?.baseUrl ?? "",
    apiKeyValue: getProviderFormApiKey(provider),
  });

  useEffect(() => {
    const resolvedApiFormat = provider.config.api?.type ?? "anthropic-messages";
    const resolvedBaseUrl = provider.config.api?.baseUrl ?? "";
    const resolvedApiKey = getProviderFormApiKey(provider);
    const resolvedLabel = getProviderFormLabel(provider);
    if (providerIdRef.current !== provider.providerId) {
      providerIdRef.current = provider.providerId;
      nameEditProviderIdRef.current = null;
      nameCompositionActiveRef.current = false;
      setEditingName(false);
      draftRevisionRef.current += 1;
      dirtyProviderFieldsRef.current.clear();
      lastSubmittedDraftSignatureRef.current = null;
      draftRef.current.apiKeyRemovalRequested = false;
      credentialDraftRevisionRef.current += 1;
    }
    const syncField = <TKey extends keyof ProviderDraftValues>(
      key: TKey,
      value: ProviderDraftValues[TKey],
      apply: (next: ProviderDraftValues[TKey]) => void,
    ) => {
      if (dirtyProviderFieldsRef.current.has(key) && draftRef.current[key] !== value) return;
      dirtyProviderFieldsRef.current.delete(key);
      draftRef.current[key] = value;
      apply(value);
    };
    syncField("nameValue", resolvedLabel, setNameValue);
    syncField("apiFormat", resolvedApiFormat, setApiFormat);
    syncField("baseUrlValue", resolvedBaseUrl, setBaseUrlValue);
    syncField("apiKeyValue", resolvedApiKey, setApiKeyValue);
  }, [provider]);

  const markDraftDirty = useCallback((field: keyof ProviderDraftValues) => {
    dirtyProviderFieldsRef.current.add(field);
    selfSaveRequestedRef.current = false;
    draftRevisionRef.current += 1;
    saveNotificationRef.current.dismissFeedback(`provider-save:${providerIdRef.current}`);
  }, []);

  const runSaveOperation = useCallback(
    async (operation: () => Promise<void>, target: ProviderSaveNotificationTarget = {}) => {
      selfSaveRequestedRef.current = true;
      const revision = draftRevisionRef.current + 1;
      draftRevisionRef.current = revision;
      const notification = saveNotificationRef.current;
      const dedupeKey = target.modelId
        ? `model-save:${notification.providerId}:${target.modelId}`
        : `provider-save:${notification.providerId}`;
      const messageValues = {
        provider: notification.providerDisplayName,
        model: target.modelId ?? "",
      };
      const messageIds = target.modelId
        ? target.operation === "delete"
          ? {
              pending: "settings.modelProvider.modelDeleting",
              success: "settings.modelProvider.modelDeleteSuccess",
              failure: "settings.modelProvider.modelDeleteFailure",
            }
          : {
              pending: "settings.modelProvider.modelSaving",
              success: "settings.modelProvider.modelSaveSuccess",
              failure: "settings.modelProvider.modelSaveFailure",
            }
        : {
            pending: "settings.modelProvider.providerSaving",
            success: "settings.modelProvider.providerSaveSuccess",
            failure: "settings.modelProvider.providerSaveFailure",
          };
      notification.showFeedback({
        key: dedupeKey,
        message: notification.formatMessage(
          {
            id: messageIds.pending,
          },
          messageValues,
        ),
        state: "pending",
        durationMs: 0,
      });
      try {
        await operation();
        if (!shouldApplyProviderSaveCompletion(draftRevisionRef.current, revision)) return;
        notification.showFeedback({
          key: dedupeKey,
          message: notification.formatMessage(
            {
              id: messageIds.success,
            },
            messageValues,
          ),
          state: "success",
        });
      } catch (error) {
        selfSaveRequestedRef.current = false;
        if (shouldApplyProviderSaveCompletion(draftRevisionRef.current, revision)) {
          notification.showFeedback({
            key: dedupeKey,
            message: notification.formatMessage(
              {
                id: messageIds.failure,
              },
              {
                ...messageValues,
                error: error instanceof Error ? error.message : String(error),
              },
            ),
            state: "failure",
            durationMs: 8_000,
            ...(target.draftOwnsRetry
              ? {}
              : {
                  actionLabel: notification.formatMessage({ id: "common.retry" }),
                  onAction: () => {
                    void runSaveOperation(operation, target).catch(() => undefined);
                  },
                }),
            dismissible: true,
            dismissLabel: notification.formatMessage({ id: "common.close" }),
          });
        }
        throw error;
      }
    },
    // runSaveOperation Participate in removing storage effect The dependent chain. intl/provider When it comes to a change of reference,
    // Replacement will also be replaced by the old effect cleanup, Then again save and form a circle; notify the identity passed ref to read.
    [],
  );

  const persistModelOrder = useCallback(
    async (modelIds: readonly string[]) => {
      const target = reorderModelIdsTargetRef.current;
      if (!target)
        throw new Error("Models cannot be reordered from here. Open the provider in Settings > Model providers to change the order.");
      await runSaveOperation(async () => {
        await target([...modelIds]);
      });
    },
    [provider.providerId, runSaveOperation],
  );
  const optimisticModelOrder = useOptimisticReorder({
    authoritativeIds: authoritativeModelIds,
    persist: persistModelOrder,
  });

  // Members and configuration only Host View A fact: Old local copies are successfully in excess/Failure will cover new ones View,
  // Even short removal of the model being edited. only keep the tracking order this clear pending intent.
  const models = useMemo(
    () => projectModelsToOrder(authoritativeModels, optimisticModelOrder.renderedIds),
    [authoritativeModels, optimisticModelOrder.renderedIds],
  );

  const saveProviderWithCleanupGuard = useCallback(
    async (nextProvider: ProviderSettingsFormProvider, onFailure?: () => void): Promise<void> => {
      const submittedCredential = {
        providerId: provider.providerId,
        revision: credentialDraftRevisionRef.current,
      };
      const operation = async () => {
        await onSave(nextProvider);
        if (
          nextProvider.personalConfig.access?.apiKey !== undefined &&
          shouldClearProviderCredentialDraft(submittedCredential, {
            providerId: providerIdRef.current,
            revision: credentialDraftRevisionRef.current,
          })
        ) {
          draftRef.current.apiKeyValue = "";
          draftRef.current.apiKeyRemovalRequested = false;
          dirtyProviderFieldsRef.current.delete("apiKeyValue");
          dirtyProviderFieldsRef.current.delete("apiKeyRemovalRequested");
          lastSubmittedDraftSignatureRef.current = null;
          setApiKeyValue("");
          setApiKeyVisible(false);
        }
      };
      await runSaveOperation(operation).catch((error) => {
        logger.warn("[ModelProviderSection] Could not save the provider draft automatically", {
          providerId: provider.providerId,
          error,
        });
        onFailure?.();
        throw error;
      });
    },
    [onSave, provider.providerId, runSaveOperation],
  );

  // Advanced API fields save immediately and only touch their own leaves of the personal overlay.
  const handleSaveApiPatch = useCallback(
    (patch: ProviderApiPatch) =>
      saveProviderWithCleanupGuard(withProviderApiPatch(provider, patch)),
    [provider, saveProviderWithCleanupGuard],
  );

  // Accounts save immediately; adding one also sends its key and headers
  // (specs/provider-account-switcher.md).
  const handleSaveAccountsPatch = useCallback(
    (patch: ProviderAccountsPatch) =>
      saveProviderWithCleanupGuard(withProviderAccountsPatch(provider, patch)),
    [provider, saveProviderWithCleanupGuard],
  );

  // The credential pool saves immediately and touches only `access.keyPool` of the overlay.
  const handleSaveAccessPatch = useCallback(
    (patch: ProviderAccessPatch) =>
      saveProviderWithCleanupGuard(withProviderAccessPatch(provider, patch)),
    [provider, saveProviderWithCleanupGuard],
  );

  const cancelIdleDraftSaveRef = useRef<() => void>(() => undefined);

  const commitPendingDraft = useCallback(
    async (reason: string, nameConfirmed = false): Promise<void> => {
      cancelIdleDraftSaveRef.current();
      const nextProvider = resolvePendingProviderDraftSave({
        provider,
        draft: draftRef.current,
        readOnlyEndpoints,
        nameConfirmed,
        now: Date.now,
      });
      if (!nextProvider) {
        return;
      }
      const signature = JSON.stringify({
        ...draftRef.current,
        nameValue: nameConfirmed ? draftRef.current.nameValue : getProviderFormLabel(provider),
      });
      if (lastSubmittedDraftSignatureRef.current === signature) return;
      lastSubmittedDraftSignatureRef.current = signature;

      // Linux Click below to switch the supplier on the left, enter the box blur and Popover The closure order is unstable
      // The connection design may not be reached before the component is removed blur This is changing here/fallback submission before unmount,
      // Avoid “new supplier interface addresses all goes back to empty.”
      logger.info("[ModelProviderSection] Saving unsubmitted supplier draft before exchange", {
        providerId: provider.providerId,
        reason,
      });
      await saveProviderWithCleanupGuard(nextProvider, () => {
        if (lastSubmittedDraftSignatureRef.current === signature) {
          lastSubmittedDraftSignatureRef.current = null;
        }
      });
    },
    [provider, readOnlyEndpoints, saveProviderWithCleanupGuard],
  );

  const idleDraftSave = useIdleTrigger(() => {
    void commitPendingDraft("idle").catch(() => undefined);
  });
  cancelIdleDraftSaveRef.current = idleDraftSave.cancel;
  const scheduleIdleDraftSave = idleDraftSave.schedule;
  const cancelIdleDraftSave = idleDraftSave.cancel;

  const handleProviderEnabledChange = async (enabled: boolean) => {
    if (savingEnabled) return;
    cancelIdleDraftSave();
    setSavingEnabled(true);
    // Save the same connection draft on the belt that has not yet been submitted, to avoid the switch save the newly entered Key Cover the old value.
    const draft =
      resolvePendingProviderDraftSave({
        provider,
        draft: draftRef.current,
        readOnlyEndpoints,
        now: Date.now,
      }) ?? provider;
    try {
      await saveProviderWithCleanupGuard({ ...draft, enabledUpdate: enabled });
    } catch {
      // Unified stored input has recorded errors and re-tested feedback; not optimistic covering authority enabled.
    } finally {
      setSavingEnabled(false);
    }
  };

  useEffect(() => {
    return () => {
      cancelIdleDraftSave();
      const cleanupAction = resolveProviderDraftCleanupAction({
        deleteRequested: deleteRequestedRef.current,
      });
      if (cleanupAction === "skip-delete") {
        // Confirmation of deletion will trigger details of the card deletion; if cleanup Continuing to comply with the preservation draft,
        // was removed provider will be delete And then again save to re-create.
        logger.info(
          "[ModelProviderSection] The Supplier in Deleted cleanup The draft is preserved",
          {
            providerId: provider.providerId,
          },
        );
        return;
      }
      if (selfSaveRequestedRef.current) {
        selfSaveRequestedRef.current = false;
        // Model Editor will first save a new effective model list, and then the optimistic upgrade of the parent class will trigger this component cleanup.
        // At this time, if it is backed up with the old draft, it will cover the newly submitted model list.
        logger.info(
          "[ModelProviderSection] Internal storage triggered upgrades jumped over cleanup The draft is preserved",
          {
            providerId: provider.providerId,
          },
        );
        return;
      }
      void commitPendingDraft("cleanup").catch(() => undefined);
    };
  }, [cancelIdleDraftSave, commitPendingDraft, provider.providerId]);

  const handleNameValueChange = useCallback(
    (value: string) => {
      markDraftDirty("nameValue");
      draftRef.current.nameValue = value;
      setNameValue(value);
    },
    [markDraftDirty],
  );

  const handleBaseUrlValueChange = useCallback(
    (value: string) => {
      markDraftDirty("baseUrlValue");
      draftRef.current.baseUrlValue = value;
      setBaseUrlValue(value);
      scheduleIdleDraftSave();
    },
    [markDraftDirty, scheduleIdleDraftSave],
  );

  const handleApiKeyValueChange = useCallback(
    (value: string) => {
      markDraftDirty("apiKeyValue");
      credentialDraftRevisionRef.current += 1;
      draftRef.current.apiKeyValue = value;
      draftRef.current.apiKeyRemovalRequested = false;
      setApiKeyValue(value);
      scheduleIdleDraftSave();
    },
    [markDraftDirty, scheduleIdleDraftSave],
  );

  const handleNameBlur = useCallback(() => {
    // Esc/The switch of the supplier first cancelled the edit intention and then happened blur Not to be preserved.
    if (nameEditProviderIdRef.current !== provider.providerId) return;
    nameEditProviderIdRef.current = null;
    setEditingName(false);
    const trimmed = draftRef.current.nameValue.trim();
    const currentLabel = getProviderFormLabel(provider);
    if (trimmed && trimmed !== currentLabel) {
      void commitPendingDraft("name-blur", true).catch(() => undefined);
    } else {
      draftRef.current.nameValue = currentLabel;
      setNameValue(currentLabel);
      dirtyProviderFieldsRef.current.delete("nameValue");
    }
  }, [commitPendingDraft, provider]);

  const handleNameKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      const action = resolveProviderNameEditKeyAction({
        key: event.key,
        compositionActive: nameCompositionActiveRef.current,
        nativeEvent: event.nativeEvent,
      });
      if (action === "commit") {
        event.preventDefault();
        (event.target as HTMLInputElement).blur();
      } else if (action === "cancel") {
        event.preventDefault();
        nameEditProviderIdRef.current = null;
        nameCompositionActiveRef.current = false;
        const label = getProviderFormLabel(provider);
        draftRef.current.nameValue = label;
        dirtyProviderFieldsRef.current.delete("nameValue");
        setNameValue(label);
        setEditingName(false);
      }
    },
    [provider],
  );

  const handleStartEditName = useCallback(() => {
    nameEditProviderIdRef.current = provider.providerId;
    nameCompositionActiveRef.current = false;
    setEditingName(true);
    requestAnimationFrame(() => nameInputRef.current?.focus());
  }, [provider.providerId]);

  const saveConnection = useCallback(
    () => void commitPendingDraft("connection-blur").catch(() => undefined),
    [commitPendingDraft],
  );

  const handleApiFormatChange = useCallback(
    (value: ProviderApiType) => {
      markDraftDirty("apiFormat");
      draftRef.current.apiFormat = value;
      setApiFormat(value);
      void commitPendingDraft("api-format-change").catch(() => undefined);
    },
    [commitPendingDraft, markDraftDirty],
  );

  const handleApiKeyBlur = useCallback(() => {
    void commitPendingDraft("api-key-blur").catch(() => undefined);
  }, [commitPendingDraft]);

  const handleRemoveApiKey = useCallback(() => {
    markDraftDirty("apiKeyRemovalRequested");
    credentialDraftRevisionRef.current += 1;
    draftRef.current.apiKeyValue = "";
    draftRef.current.apiKeyRemovalRequested = true;
    setApiKeyValue("");
    void commitPendingDraft("remove-api-key").catch(() => undefined);
  }, [commitPendingDraft, markDraftDirty]);

  const handleTextCommitKeyDown = useCallback((event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") {
      return;
    }
    // The candidate confirmed Enter cannot be submitted as a form. local ref covered
    // Electron/macOS on nativeEvent.isComposing Return early false The time order.
    if (
      isImeComposingKeyEvent({
        compositionActive: technicalInputCompositionActiveRef.current,
        nativeEvent: event.nativeEvent,
      })
    ) {
      return;
    }
    event.currentTarget.blur();
  }, []);
  const handleTechnicalInputCompositionStart = useCallback(() => {
    technicalInputCompositionActiveRef.current = true;
  }, []);
  const handleTechnicalInputCompositionEnd = useCallback(() => {
    technicalInputCompositionActiveRef.current = false;
  }, []);

  const handleTestModel = useCallback(
    async (model: string): Promise<ModelConnectivityResult> => {
      if (!onTestModel) {
        return Promise.resolve({
          success: false,
          error: { message: "Model connectivity test is unavailable" },
        });
      }

      // The connection test has been Renderer The model is quickly delivered to the external layer to be re-save, overlooking the model draft
      // revision The boundary. now only flush The only card Provider The draft; Service Waiting for the same Provider
      // Operating team and Registry Updated and officially completed providerId/modelId create Model.
      await commitPendingDraft("connectivity-test");
      return onTestModel(provider.providerId, model);
    },
    [commitPendingDraft, onTestModel, provider.providerId],
  );

  const handleModelCommit = useCallback(
    async (
      originalModelId: string,
      nextModel: ProviderSettingsFormModel,
      basedOnRevision: number,
    ): Promise<void> => {
      const trimmed = nextModel.modelId.trim();
      const index = models.findIndex((model) => model.modelId === originalModelId);
      const currentModel = models[index];
      if (!currentModel || !trimmed || !onSavePersonalModelDraft) {
        throw new Error(
          "Orvlet cannot save this model here. Check the model ID and the selected provider.",
        );
      }
      const next = [...models];
      next[index] = { ...nextModel, modelId: trimmed, hasPersonalConfig: true };
      if (JSON.stringify(next) === JSON.stringify(models)) {
        return;
      }
      await runSaveOperation(
        async () => {
          await onSavePersonalModelDraft({
            providerId: provider.providerId,
            originalModelId: currentModel.modelId,
            nextModelId: trimmed,
            personalConfig: structuredClone(nextModel.personalConfig),
            ...(nextModel.useRecommendedConfig === undefined
              ? {}
              : { useRecommendedConfig: nextModel.useRecommendedConfig }),
            basedOnRevision,
          });
        },
        { modelId: trimmed, draftOwnsRetry: true },
      );
    },
    [models, onSavePersonalModelDraft, provider.providerId, runSaveOperation],
  );

  const handleDeleteModel = useCallback(
    (modelId: string) => {
      const index = models.findIndex((model) => model.modelId === modelId);
      const model = models[index];
      if (!model) {
        return;
      }
      if (!model.builtin) {
        void runSaveOperation(
          async () => {
            if (!onDeletePersonalModel)
              throw new Error(
                "You cannot remove a personal model from this view.",
              );
            await onDeletePersonalModel(provider.providerId, model.modelId);
          },
          { modelId: model.modelId, operation: "delete" },
        ).catch((error) => {
          logger.warn("[ModelProviderSection] Could not remove the personal model", {
            providerId: provider.providerId,
            modelId: model.modelId,
            error,
          });
        });
        return;
      }
    },
    [models, onDeletePersonalModel, provider.providerId, runSaveOperation],
  );

  const handleModelEnabledChange = useCallback(
    async (modelId: string, enabled: boolean) => {
      if (!onSetPersonalModelEnabled)
        throw new Error("You cannot enable or disable a model from this view.");
      await runSaveOperation(
        () =>
          onSetPersonalModelEnabled(provider.providerId, modelId, enabled).then(() => undefined),
        { modelId },
      );
    },
    [onSetPersonalModelEnabled, provider.providerId, runSaveOperation],
  );

  const handleAddModel = useCallback(
    async (model: ProviderSettingsFormModel) => {
      if (!onAddPersonalModel)
        throw new Error("You cannot add a personal model from this view.");
      const added = { ...model, modelId: model.modelId.trim(), hasPersonalConfig: true };
      if (!added.modelId) return;
      await runSaveOperation(
        async () => {
          await onAddPersonalModel(
            provider.providerId,
            added.modelId,
            structuredClone(added.personalConfig),
            added.useRecommendedConfig,
          );
        },
        { modelId: added.modelId, draftOwnsRetry: true },
      );
    },
    [onAddPersonalModel, provider.providerId, runSaveOperation],
  );

  const handleReorderModelIds = useCallback(
    (modelIds: string[]) => {
      if (!onReorderModelIds) return;
      void optimisticModelOrder.commit(modelIds).catch((error) => {
        logger.warn("[ModelProviderSection] Could not save the personal model order", {
          providerId: provider.providerId,
          error,
        });
      });
    },
    [onReorderModelIds, optimisticModelOrder, provider.providerId],
  );

  const handleDeleteProvider = useCallback(() => {
    runProviderDeleteWithDraftCleanupGuard({
      deleteRequestedRef,
      onDelete,
    });
  }, [onDelete]);

  const headerProviderName = providerDisplayName;
  const isApiKeyProvider = isApiKeyAccess(provider.config.access);
  const effectiveHeaderVisible = headerVisible && statusSection === undefined;

  return (
    <div className="space-y-3">
      {effectiveHeaderVisible ? (
        <ProviderCardHeader
          providerName={headerProviderName}
          logo={provider.config.logo}
          templateId={provider.templateId}
          editingName={editingName}
          nameValue={nameValue}
          nameInputRef={nameInputRef}
          nameEditable={nameEditable}
          onNameChange={handleNameValueChange}
          onNameBlur={handleNameBlur}
          onNameKeyDown={handleNameKeyDown}
          onNameCompositionStart={() => {
            nameCompositionActiveRef.current = true;
          }}
          onNameCompositionEnd={() => {
            nameCompositionActiveRef.current = false;
          }}
          onStartEditName={handleStartEditName}
          onDelete={onDelete ? handleDeleteProvider : undefined}
          actionsVisible={headerActionsVisible}
          providerToggle={
            <ControlHintTooltip
              standalone
              title={intl.formatMessage({
                id: provider.enabled
                  ? "settings.modelProvider.disableProvider"
                  : "settings.modelProvider.enableProvider",
              })}
            >
              {/* Tooltip of data-state cannot be covered Switch of checked The state, otherwise the orbit style will disappear. */}
              <span className="inline-flex">
                <Switch
                  // Sharing the extension 12px, It will cover the neighboring menu; this title bar is only retained 4px horizontal heat zone.
                  className="after:-inset-x-1"
                  data-testid="model-provider-enabled-switch"
                  aria-label={intl.formatMessage({
                    id: provider.enabled
                      ? "settings.modelProvider.disableProvider"
                      : "settings.modelProvider.enableProvider",
                  })}
                  checked={provider.enabled}
                  disabled={savingEnabled}
                  onCheckedChange={(enabled) => {
                    void handleProviderEnabledChange(enabled);
                  }}
                />
              </span>
            </ControlHintTooltip>
          }
        />
      ) : null}

      {blockedReason ? (
        <p
          className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-ui-base text-warning"
          data-testid="provider-managed-block"
          role="note"
        >
          {blockedReason}
        </p>
      ) : null}

      {statusSection}

      <div className="space-y-3">
        {
          <ProviderConnectionSection
            provider={provider}
            readOnly={readOnlyEndpoints}
            apiFormat={apiFormat}
            baseUrlValue={baseUrlValue}
            onApiFormatChange={handleApiFormatChange}
            onBaseUrlChange={handleBaseUrlValueChange}
            onBaseUrlBlur={saveConnection}
            onBaseUrlKeyDown={handleTextCommitKeyDown}
            onBaseUrlCompositionStart={handleTechnicalInputCompositionStart}
            onBaseUrlCompositionEnd={handleTechnicalInputCompositionEnd}
          />
        }

        <OllamaCloudAccountSection provider={provider} />

        {isApiKeyProvider ? (
          <ProviderCredentialSourceSection
            provider={provider}
            readOnly={readOnlyEndpoints}
            onSaveAccessPatch={handleSaveAccessPatch}
            onSaveApiPatch={handleSaveApiPatch}
            apiKeySlot={
              !provider.config.access?.credentialSource ? (
                <ProviderApiKeySection
                  apiKeyValue={apiKeyValue}
                  apiKeyVisible={apiKeyVisible}
                  hasSavedApiKey={getProviderFormHasApiKey(provider)}
                  onRemoveApiKey={handleRemoveApiKey}
                  presetApiKeyUrl={presetApiKeyUrl}
                  onOpenPresetApiKey={onOpenPresetApiKey}
                  onApiKeyChange={handleApiKeyValueChange}
                  onApiKeyBlur={handleApiKeyBlur}
                  onApiKeyKeyDown={handleTextCommitKeyDown}
                  onApiKeyCompositionStart={handleTechnicalInputCompositionStart}
                  onApiKeyCompositionEnd={handleTechnicalInputCompositionEnd}
                  onToggleApiKeyVisibility={() => setApiKeyVisible((value) => !value)}
                  apiKeyOptional={
                    isLocalNetworkBaseUrl(baseUrlValue) && !getProviderFormApiKeyRequired(provider)
                  }
                  apiKeyHint={getProviderFormApiKeyHint(provider)}
                />
              ) : null
            }
          />
        ) : null}

        {/* Accounts and a credential pool exclude each other (specs/provider-account-switcher.md). */}
        {isApiKeyProvider &&
        getProviderFormHasApiKey(provider) &&
        !provider.config.access?.credentialSource &&
        !(provider.config.access?.keyPool?.keys.length ?? 0) ? (
          <ProviderAccountsSection
            provider={provider}
            providerName={getProviderFormLabel(provider)}
            readOnly={readOnlyEndpoints}
            onSaveAccountsPatch={handleSaveAccountsPatch}
          />
        ) : null}

        {isApiKeyProvider &&
        getProviderFormHasApiKey(provider) &&
        !provider.config.access?.credentialSource &&
        !provider.config.access?.accounts ? (
          <ProviderKeyPoolSection
            provider={provider}
            readOnly={readOnlyEndpoints}
            onSaveAccessPatch={handleSaveAccessPatch}
          />
        ) : null}

        {/* Local endpoint pool (specs/ollama-endpoint-pools.md): only a local OpenAI-compatible provider. */}
        {endpointPoolCandidates &&
        provider.config.api?.type === "openai-chat-completions" &&
        isLocalNetworkBaseUrl(provider.config.api?.baseUrl) ? (
          <ProviderEndpointPoolSection
            providerId={provider.providerId}
            providerName={getProviderFormLabel(provider)}
            providerBaseUrl={provider.config.api?.baseUrl}
            providerApiType={provider.config.api?.type}
            modelIds={models.map((model) => model.modelId)}
            candidates={endpointPoolCandidates}
            selectedProviderIds={provider.config.access?.endpointPool?.providerIds ?? []}
            disabledReason={readOnlyEndpoints ? "This provider's endpoints are managed elsewhere." : undefined}
            onSave={(providerIds) => {
              // A canary stays selected while it is still a member.
              const canary = provider.config.access?.endpointPool?.canary;
              return handleSaveAccessPatch({
                endpointPool: providerIds.length
                  ? { providerIds, ...(canary && providerIds.includes(canary.providerId) ? { canary } : {}) }
                  : null,
              });
            }}
          />
        ) : null}
        {endpointPoolCandidates &&
        provider.config.api?.type === "openai-chat-completions" &&
        isLocalNetworkBaseUrl(provider.config.api?.baseUrl) &&
        (provider.config.access?.endpointPool?.providerIds.length ?? 0) > 0 ? (
          <ProviderEndpointCanarySection
            providerId={provider.providerId}
            pool={provider.config.access!.endpointPool!}
            memberNames={Object.fromEntries(endpointPoolCandidates.map((candidate) => [candidate.providerId, candidate.displayName]))}
            disabledReason={readOnlyEndpoints ? "This provider's endpoints are managed elsewhere." : undefined}
            onSave={(endpointPool) => handleSaveAccessPatch({ endpointPool: endpointPool ? { ...endpointPool, providerIds: [...endpointPool.providerIds] } : null })}
          />
        ) : null}

        <ProviderPrivacyFilterSection
          provider={provider}
          readOnly={readOnlyEndpoints}
          onSave={handleSaveApiPatch}
        />

        <ProviderAdvancedSection
          provider={provider}
          readOnly={readOnlyEndpoints}
          headersEditable={isApiKeyProvider}
          onSaveApiPatch={handleSaveApiPatch}
        />

        <ProviderModelsSection
          // differently Provider It may have the same name model; it can not be reused by the previous supplier’s open-in draft and version.
          key={provider.providerId}
          providerId={provider.providerId}
          providerName={getProviderFormLabel(provider)}
          providerEnabled={provider.enabled}
          models={models}
          onTestModel={onTestModel ? handleTestModel : undefined}
          onModelCommit={handleModelCommit}
          onModelEnabledChange={handleModelEnabledChange}
          onDeleteModel={handleDeleteModel}
          onAddModel={handleAddModel}
          openDiscoveryOnMount={openModelDiscoveryOnMount === true}
          {...(onAddDiscoveredModels
            ? {
                onAddDiscoveredModels: async (
                  runtime: DiscoveredRuntimeKind,
                  discovered: readonly DiscoveredModel[],
                ) => {
                  await onAddDiscoveredModels(provider.providerId, runtime, discovered);
                },
              }
            : {})}
          onReorderModelIds={onReorderModelIds ? handleReorderModelIds : undefined}
          onApplyProviderModelMetadata={
            onApplyProviderModelMetadata
              ? (entries, basedOnRevision) =>
                  onApplyProviderModelMetadata(provider.providerId, entries, basedOnRevision)
              : undefined
          }
          settingsRevision={settingsRevision ?? 0}
          // What each model is sent on this provider (specs/model-capability-lifecycle.md).
          {...(provider.config.api?.type
            ? {
                requestContext: {
                  providerId: provider.providerId,
                  apiType: provider.config.api.type,
                  ...(provider.config.access?.credentialSource?.type
                    ? { credentialSourceType: provider.config.access.credentialSource.type }
                    : {}),
                  baseUrl: provider.config.api.baseUrl ?? null,
                  requestOptions: provider.config.api.requestOptions ?? null,
                },
              }
            : {})}
        />
      </div>
    </div>
  );
}
