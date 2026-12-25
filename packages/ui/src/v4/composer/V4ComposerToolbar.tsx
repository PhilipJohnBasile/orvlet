/* oxlint-disable eslint(max-lines) -- V4ComposerToolbar gathers three groups: model selection/thinking depth/context usage; splitting it up further would break the toolbar hotkeys and the model directory memo shared state. */
/**
 * V4 composer toolbar.
 *
 * Renders all pure-props components recovered from chat-input-toolbar (ModelConfigSelect /
 * ChatModeSwitchControl / ThoughtLevelCycleControl / ChatContextUsage); its appearance matches the old
 * ChatInputToolbar, but the condition is entirely new v4 wiring, not a resurrection of the old ChatInputToolbar
 * effect chain / old protocol write path:
 * - The current model/level comes from the Composer; the session amount comes from the operating snapshot.usage.contextWindow
 * - Models, thinking depths and modes are only updated on the next Composer submission
 * - Model static facts come from the host ModelSelectionView; workspace configOptions only provides
 *   mode, not model presentation
 *
 * New tasks show the same Composer facts as an existing session; prewarm does not add the model or archive.
 * Submitted by the host (SessionPane) together with the frozen selection carried by the submission.
 * The three groups cannot be gated as a whole on config !== null — the draft would not be rendered at all.
 */
import { ComposerTaskCostFooter } from "@/task-cost/ComposerTaskCostFooter.js";
import {
  ModelConfigSelect,
  orderModelGroupsByPlacement,
  type ModelSelectGroup,
  type ModelSelectGroupItem,
} from "@/ModelConfigSelect.js";
import { useNextTurnAiStore } from "@/store/nextTurnAiStore.js";
import { ModelSwitchWarningDialog } from "@/v4/composer/ModelSwitchWarningDialog.js";
import { V4ComposerFastModeToggle } from "@/v4/composer/V4ComposerFastModeToggle.js";
import { supportedTaskServiceTierChoices } from "@/settings/model-provider-section/ProviderRequestOptionsField.js";
import { ComposerMachineChip } from "@/v4/composer/ComposerMachineChip.js";
import {
  ComposerPrivacyFilterBadge,
  isPrivacyFilterActiveForProvider,
} from "@/v4/composer/ComposerPrivacyFilterBadge.js";
import { V4ComposerAccountPicker } from "@/v4/composer/V4ComposerAccountPicker.js";
import {
  dismissModelSwitchWarning,
  filterAvailableRecentConfigurations,
  isModelSwitchWarningDismissed,
  readRecentModelConfigurations,
  shouldWarnBeforeModelSwitch,
} from "@/v4/composer/recentModelConfigurations.js";
import { formatReasoningLevelLabel } from "@/v4/configChangeNotice.js";
import { ThoughtLevelCycleControl } from "@/chat-input-toolbar/ThoughtLevelCycleControl.js";
import { ChatContextUsage } from "@/chat-input-toolbar/display.js";
import {
  resolveComposerModelTriggerDisplay,
  shouldShowManageModelsAction,
} from "@/chat-input-toolbar/modelSelection.js";
import { getNextThoughtLevelValue } from "@/chat-input-toolbar/thoughtLevelOptions.js";
import { Button } from "@/components/ui/button.js";
import type { ModelSelectionState } from "@/hooks/useModelSelectionView.js";
import { useToolbarConfigOptions } from "@/hooks/useOrvletConfig.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { normalizeModelPickerVisibility } from "@orvlet/shared/model-picker-visibility";
import {
  applyModelPickerVisibility,
  decodeTypedModelValue,
  isRecentVisible,
} from "@/lib/modelPickerModel.js";
import {
  buildHarnessModelSelectGroup,
  harnessForPickerValue,
} from "@/lib/modelPickerHarnesses.js";
import { dispatchExternalAgentSwitch } from "@/external-agents/switchEvent.js";
import { useExternalAgentCatalog } from "@/external-agents/useExternalAgentCatalog.js";
import { useDraftExternalAgentStore } from "@/store/draftExternalAgentStore.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

import {
  buildRegistryModelSelectGroups,
  modelDisplayNameFields,
} from "@/lib/modelSelectionGroups.js";
import {
  residentAnnotationForModel,
  resolveResidentLocalModelIndex,
  type ResidentLocalModelIndex,
} from "@/lib/residentLocalModels.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";

import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { logger } from "@/logger.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { notReadyProviders, type NotReadyProvider } from "@/lib/modelReadiness.js";
import { comparisonModelIdFromPickerValue, setPendingComparePreselect } from "@/lib/comparePreselect.js";
import type { V4ComposerConfigPicker } from "@/v4/composer/configPickerState.js";
import {
  resolveDraftDisplayedConfig,
  resolveDraftModelThoughtOption,
  resolveDraftThoughtCurrentValue,
} from "@/v4/composer/draftWorkspaceDefaults.js";
import { fixedModelDefaultThoughtOption } from "@/lib/modelThoughtOption.js";
import { resolveV4ModelTriggerDisplay } from "@/v4/composer/modelTriggerDisplay.js";
import { useToolbarShortcutBindings } from "@/v4/composer/toolbarShortcuts.js";
import { useModelCycleShortcut } from "@/v4/composer/useModelCycleShortcut.js";
import { useModelPickerOnOpenRefresh } from "@/v4/composer/useModelPickerOnOpenRefresh.js";
import { isApiKeyAccess } from "@orvlet/provider";
import type { ModelSelectionView } from "@orvlet/services";
import {
  TID_V4_COMPOSER_INPUT,
  TID_V4_MODEL_CONFIG,
  formatModelDisplayName,
  ORVLET_AGENT_PROVIDER,
  type OrvletConfigOption,
  type OrvletProvider,
} from "@orvlet/shared";
import type {
  SessionConfigState,
  SessionPhase,
  SessionUsageState,
  TaskServiceTierSelection,
} from "@orvlet/shared/orvlet-protocol-v4";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { useMultiModelSelectionStore } from "@/store/multiModelSelectionStore.js";
import {
  buildFanOutModelEntries,
  multiModelSelectionKey,
} from "@/v4/fan-out/multiModelSelection.js";
import {
  COMPOSER_OPTIONS_TOOLBAR_VARIANT_SLOT,
  ComposerOptionsRow,
  ComposerOptionsSection,
  V4ComposerOptions,
} from "@/v4/composer/V4ComposerOptions.js";

// Restored parts (model selection migration): V4ComposerModeControls, with the extra pieces split out:
// Some consumers (ConversationComposer) still import from this module, so the interface is unchanged.
export { V4ComposerModeSwitch } from "@/v4/composer/V4ComposerModeControls.js";

const V4_COMPOSER_INPUT_SELECTOR = `[data-testid="${TID_V4_COMPOSER_INPUT}"]`;
const MODEL_SELECTION_LOADING_STATE: ModelSelectionState = { status: "loading" };
const RECENT_MODEL_VALUE_PREFIX = "recent-model:";
const NOT_READY_PICKER_VALUE_PREFIX = "not-ready-provider:";
const EMPTY_MULTI_SELECTION: readonly string[] = [];

/** Stable callback (hotkey) hook; individual instances only handle the options this component owns, while the rest of the actions are placeholders). */
function noop(): void {}

export interface ModelSelectionSource {
  provider: string;
  model: string;
}

export interface V4ComposerToolbarProps {
  externalPlanOnly?: boolean;
  taskPermissionModes?: readonly string[] | undefined;
  workspacePath: string;
  workspaceIdentity?: string;
  modelSelectionView?: ModelSelectionView | null;
  modelSelectionState?: ModelSelectionState;
  modelSelectionReload?: () => void;
  sessionId: string | null;
  phase: SessionPhase | null;
  provider?: OrvletProvider;
  /** Whether the current toolbar is running in the Web remote control shell. */
  /** Whether the current viewport is using the phone layout. */
  isMobileViewport?: boolean;
  /** For a draft (sessionId=null), it only distinguishes how new tasks are presented, without changing the source of the selection. */
  draftMode?: boolean;
  /** The current scope of the Composer selection; new tasks and existing sessions only show this status. */
  draftConfig?: Partial<SessionConfigState>;
  usage: SessionUsageState | null;
  disabled: boolean;
  /** The config picker inside each individual composer is owned by it; it is only renderer-local presentation. */
  activeConfigPicker: V4ComposerConfigPicker | null;
  /** `/model <text>` (row 2233): text the model picker's search starts with on open. */
  modelPickerInitialSearch?: string;
  /** The session's persisted processing-tier choice; drafts display inherit until explicitly changed. */
  serviceTierSelection?: TaskServiceTierSelection;
  onServiceTierSelectionChange?: (selection: TaskServiceTierSelection) => void;
  onConfigPickerOpenChange: (picker: V4ComposerConfigPicker, open: boolean) => void;
  /**
   * Select the model (providerId/modelId from the catalogue value), decoded by the Composer owner for update and persistence.
   * sourceModel is the source of this user operation, not from Session Projects' CAS or think archives.
   */
  onSelectModel: (
    provider: string,
    model: string,
    sourceModel: ModelSelectionSource | null,
  ) => void;
  /** Thinking in depth; modelContext fixes the target model of this user operation. */
  onSelectThought: (thought: string, modelContext: { provider: string; model: string }) => void;
  onSwitchMode: (mode: string) => void;
  /** When prepare/configOptions fails, the custom provider chooses to go through the workspace recovery chain. */
  onRecoverCustomModelSelection?: (
    value: string,
    sourceModel: ModelSelectionSource | null,
  ) => Promise<void> | void;
  onSendCompressionCommand?: (command: string) => void;
  /**
   * Labelled secondary controls composed by the ConversationComposer; rendered inside the
   * Options popover next to this toolbar's own secondary controls (specs/composer-controls.md,
   * "Control grouping"). Their owners and command paths stay with the composer.
   */
  optionsControls?: ReactNode;
  /** The composer's context window meter (normal headroom), shown as the first Context & account row. */
  contextWindowControl?: ReactNode;
  /** True when the no-model warning banner above the composer already presents the primary Set up a model action. */
  modelSetupBannerVisible?: boolean;
}

/** model / Thinking in depth / context usage rendered on the left side of the send button, in the same place as the old UI. */
function V4ComposerModelControlsImpl({
  workspacePath,
  workspaceIdentity,
  modelSelectionView = null,
  modelSelectionState = MODEL_SELECTION_LOADING_STATE,
  modelSelectionReload,
  provider,
  sessionId,
  draftMode = false,
  draftConfig,
  serviceTierSelection = "inherit",
  onServiceTierSelectionChange,
  usage,
  disabled,
  activeConfigPicker,
  modelPickerInitialSearch,
  onConfigPickerOpenChange,
  onSelectModel,
  onSelectThought,
  onSendCompressionCommand,
  onRecoverCustomModelSelection,
  optionsControls,
  contextWindowControl,
  modelSetupBannerVisible = false,
}: V4ComposerToolbarProps) {
  const { intl, locale } = useOrvletIntl();

  const displayProvider = provider ?? ORVLET_AGENT_PROVIDER;
  // Configuration to read: when the workspace has no listing (taskId=null), do not read old session state.
  const { error: configOptionsError } = useToolbarConfigOptions(
    workspacePath,
    null,
    workspaceIdentity,
  );
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const settingsSnapshot = useOptionalSettingsSnapshot();
  const harnessCatalog = useExternalAgentCatalog({
    workspacePath,
    workspaceIdentity: workspaceIdentity ?? null,
    loadOnMount: false,
    watchAvailability: activeConfigPicker === "model" && settingsSnapshot?.offlineMode !== true,
  });
  const chooseDraftExternalAgent = useDraftExternalAgentStore((state) => state.choose);
  const modelTriggerRef = useRef<HTMLSpanElement | null>(null);
  const modelCycleAnchorRef = useRef<HTMLSpanElement | null>(null);
  const thoughtTriggerRef = useRef<HTMLSpanElement | null>(null);
  // Ctrl+M Heat key: increased openRequestKey request ModelConfigSelect Open the menu (Old) handleOpenModelMenuShortcut The word).
  const [modelMenuOpenRequestKey, setModelMenuOpenRequestKey] = useState(0);
  const [recoveryPending, setRecoveryPending] = useState(false);
  const handleOpenModelMenuShortcut = useCallback(() => {
    setModelMenuOpenRequestKey((current) => current + 1);
  }, []);
  const handleModelPickerOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        setRecentConfigurations(readRecentModelConfigurations());
      }
      onConfigPickerOpenChange("model", open);
    },
    [onConfigPickerOpenChange],
  );
  const handleThoughtPickerOpenChange = useCallback(
    (open: boolean) => {
      onConfigPickerOpenChange("thought", open);
    },
    [onConfigPickerOpenChange],
  );

  const modelOption = modelSelectionView?.providers.some((provider) => provider.models.length > 0)
    ? ({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "",
        options: [],
      } satisfies OrvletConfigOption)
    : undefined;

  // The empty model/The archive was Session The old value is returned, the interface shows a contradiction with the actual state that cannot be submitted.
  // Initiation has been Composer owner Completed; the display layer only consumes it and cannot re-add value.
  const effectiveConfig = useMemo<SessionConfigState | null>(() => {
    return resolveDraftDisplayedConfig(draftConfig ?? {});
  }, [draftConfig]);

  const selectedTierProvider = modelSelectionView?.providers.find(
    (candidate) =>
      candidate.providerId ===
      (effectiveConfig?.modelSelection?.providerId ?? effectiveConfig?.provider),
  );
  const selectedTierApi = selectedTierProvider?.config.api;
  // The selected model's own speeds on its provider (specs/model-capability-lifecycle.md).
  const selectedTierModelControls = selectedTierProvider?.models.find(
    (candidate) => candidate.modelId === (effectiveConfig?.modelSelection?.modelId ?? effectiveConfig?.model),
  )?.config.properties?.requestControls;
  const taskTierChoices = useMemo(
    () =>
      supportedTaskServiceTierChoices(
        selectedTierApi
          ? {
              apiType: selectedTierApi.type,
              credentialSourceType: selectedTierProvider?.config.access?.credentialSource?.type,
              baseUrl: selectedTierApi.baseUrl,
              modelControls: selectedTierModelControls ?? null,
            }
          : undefined,
      ),
    [selectedTierApi, selectedTierProvider?.config.access?.credentialSource?.type, selectedTierModelControls],
  );

  // Log high-frequency interaction diagnostics at debug level to avoid production log growth.
  useEffect(() => {
    if (!draftMode) return;
    logger.debug("[v4-toolbar] draft effectiveConfig changed", {
      provider: effectiveConfig?.provider ?? null,
      model: effectiveConfig?.model ?? null,
      thought: effectiveConfig?.thought ?? null,
      modelSelectionRevision: modelSelectionView?.revision ?? null,
    });
  }, [draftMode, effectiveConfig, modelSelectionView?.revision]);

  // The current code value of the project model: provider The fate directory is encoded by custom model, otherwise it becomes naked model id.
  const rawModelValue = useMemo(() => {
    if (!effectiveConfig || !effectiveConfig.model) return "";
    const providerExists = modelSelectionView?.providers.some(
      (candidate) => candidate.providerId === effectiveConfig.provider,
    );
    if (providerExists) {
      return encodeCustomModelValue(effectiveConfig.provider, effectiveConfig.model);
    }
    return effectiveConfig.model;
  }, [effectiveConfig, modelSelectionView]);

  // Hidden models leave the picker and pinned ones come first; the current model always stays
  // (specs/model-picker-visibility.md).
  const modelPickerVisibility = useMemo(
    () => normalizeModelPickerVisibility(settingsSnapshot?.modelPickerVisibility),
    [settingsSnapshot?.modelPickerVisibility],
  );
  const [residentLocalModels, setResidentLocalModels] = useState<ResidentLocalModelIndex | null>(null);
  const modelSelectGroups = useMemo<ModelSelectGroup[]>(() => {
    if (!modelSelectionView) return [];
    const groups = applyModelPickerVisibility(
      buildRegistryModelSelectGroups(displayProvider, modelSelectionView, residentLocalModels),
      modelPickerVisibility,
      rawModelValue,
    );
    const harnessGroup = buildHarnessModelSelectGroup(harnessCatalog.result?.agents, { workOffline: settingsSnapshot?.offlineMode === true });
    return orderModelGroupsByPlacement(harnessGroup ? [...groups, harnessGroup] : groups);
  }, [displayProvider, harnessCatalog.result?.agents, intl, modelPickerVisibility, modelSelectionView, rawModelValue, residentLocalModels, settingsSnapshot?.offlineMode]);
  const levelsForModel = useCallback(
    (ref: { providerId: string; modelId: string }): string[] =>
      resolveDraftModelThoughtOption(ref.providerId, ref.modelId, modelSelectionView)?.options?.map((option) => option.value) ?? [],
    [modelSelectionView],
  );

  // Repair: Restore the “Management Model” entrance (Old Version) onManageModels = Open the settings page and locate the model supplier area).
  const handleOpenModelProviderSettings = useCallback(() => {
    setPendingSettingsSectionIntent("modelProvider");
    openSettingsTab();
  }, [openSettingsTab]);
  const handleOpenModelLibrary = useCallback(() => {
    setPendingSettingsSectionIntent("modelLibrary");
    openSettingsTab();
  }, [openSettingsTab]);
  // Row P2-2: the picker ends with "Get more models…" (the Model library) ahead of Manage models.
  // Row P2-3: "Compare with…" opens Compare models with the current model already chosen.
  const handleCompareWithCurrentModel = useCallback(() => {
    const modelId = comparisonModelIdFromPickerValue(rawModelValue);
    if (modelId) setPendingComparePreselect(modelId);
    setPendingSettingsSectionIntent("modelComparisons");
    openSettingsTab();
  }, [openSettingsTab, rawModelValue]);
  const nextTurnArmed = useNextTurnAiStore((state) => state.armed);
  const pendingNextTurnModel = useNextTurnAiStore((state) => (sessionId ? state.bySessionId[sessionId] : undefined));
  const pendingNextTurnAgent = useNextTurnAiStore((state) => (sessionId ? state.agentBySessionId[sessionId] : undefined));
  const pendingNextTurn = pendingNextTurnAgent ?? pendingNextTurnModel;
  const getMoreModelsFooter = useMemo(
    () => [
      ...(sessionId
        ? [
            {
              key: "next-turn-only",
              label: intl.formatMessage({ id: "chat.toolbar.model.nextTurnOnly" }),
              selected: nextTurnArmed,
              keepOpen: true,
              onSelect: () => useNextTurnAiStore.getState().setArmed(!useNextTurnAiStore.getState().armed),
            },
          ]
        : []),
      { key: "get-more-models", label: intl.formatMessage({ id: "chat.toolbar.model.getMore" }), onSelect: handleOpenModelLibrary },
      { key: "compare-with", label: intl.formatMessage({ id: "chat.toolbar.model.compareWith" }), onSelect: handleCompareWithCurrentModel },
    ],
    [handleCompareWithCurrentModel, handleOpenModelLibrary, intl, nextTurnArmed, sessionId],
  );
  // Debounced, non-blocking refresh when the model picker opens (specs/model-picker-visibility.md,
  // WS-2F): refreshes provider settings, model selection, local resident state, and harness catalog
  // without blocking typing or discarding cached models on failure/offline.
  const optionalServices = useOptionalServices();
  const [notReadyProviderList, setNotReadyProviderList] = useState<NotReadyProvider[]>([]);
  const handleModelPickerRefresh = useCallback(
    async (signal: AbortSignal) => {
      void harnessCatalog.refresh().catch(() => {});
      const providerSettingsService = optionalServices?.providerSettingsService;
      if (providerSettingsService) {
        await providerSettingsService.refresh("model-picker-open").catch(() => {});
        if (signal.aborted) return;
        modelSelectionReload?.();
        void providerSettingsService
          .getView()
          .then((view) => {
            if (!signal.aborted) setNotReadyProviderList(notReadyProviders(view));
          })
          .catch(() => {});
        void providerSettingsService
          .getOrvletEngineState()
          .then((engineState) => {
            if (!signal.aborted) setResidentLocalModels(resolveResidentLocalModelIndex(engineState));
          })
          .catch(() => {
            if (!signal.aborted) setResidentLocalModels(null);
          });
      } else {
        modelSelectionReload?.();
      }
    },
    [harnessCatalog, modelSelectionReload, optionalServices],
  );
  useModelPickerOnOpenRefresh({
    open: activeConfigPicker === "model",
    workOffline: settingsSnapshot?.offlineMode === true,
    scopeKey: workspaceKey,
    runRefresh: handleModelPickerRefresh,
  });
  const notReadyGroups = useMemo(
    () => ({
      label: intl.formatMessage({ id: "chat.toolbar.model.notReady" }),
      providers: notReadyProviderList.map((provider) => ({ key: provider.providerId, label: provider.label, reason: provider.reason })),
      reasons: {
        "needs-key": intl.formatMessage({ id: "chat.toolbar.model.notReady.needsKey" }),
        incomplete: intl.formatMessage({ id: "chat.toolbar.model.notReady.incomplete" }),
      },
      onPick: handleOpenModelProviderSettings,
    }),
    [handleOpenModelProviderSettings, intl, notReadyProviderList],
  );
  // Row 3226: a provider that cannot serve a request yet stays in its Local or Cloud section with the reason, as a row that
  // opens Settings on Model providers, instead of a separate bucket.
  const pickerModelGroups = useMemo<ModelSelectGroup[]>(() => {
    if (notReadyProviderList.length === 0) return modelSelectGroups;
    const extra: ModelSelectGroup[] = notReadyProviderList.map((provider) => ({
      key: `not-ready:${provider.providerId}`,
      label: provider.label,
      placement: provider.placement,
      directItems: true,
      items: [
        {
          key: `not-ready:${provider.providerId}`,
          value: `${NOT_READY_PICKER_VALUE_PREFIX}${provider.providerId}`,
          name: provider.label,
          providerLabel: provider.label,
          unavailableReason: notReadyGroups.reasons[provider.reason],
        },
      ],
    }));
    return orderModelGroupsByPlacement([...modelSelectGroups, ...extra]);
  }, [modelSelectGroups, notReadyGroups.reasons, notReadyProviderList]);
  const showManageModelsAction = shouldShowManageModelsAction(handleOpenModelProviderSettings);
  // With no model configured the picker's only entry leads to setup, so it says so.
  // Until the model list has loaded, "no model" is unknown, not true (specs/provider-neutral-models.md).
  const modelListLoaded = modelSelectionView != null;
  const manageModelsLabel = intl.formatMessage({
    id:
      modelListLoaded && modelSelectGroups.length === 0
        ? "chat.toolbar.model.setUpModel"
        : "chat.toolbar.model.manageModels",
  });

  // The trigger shows the bottom — `<synthetic>` (Claude SDK recovery of the synthetic model) or the current model
  // not in the option group (invalid)/the bottom line/withdrawn) → return to occupied/by default "Select the model" does not directly show the position or failure within the protocol
  // model id. Repeated to survive resolveModelSelectTriggerDisplay.
  const triggerDisplay = useMemo(
    () =>
      resolveComposerModelTriggerDisplay({
        modelListLoaded,
        rawModelValue,
        modelGroups: modelSelectGroups,
        showManageModelsAction,
        manageModelsLabel,
      }),
    [manageModelsLabel, modelListLoaded, modelSelectGroups, rawModelValue, showManageModelsAction],
  );
  const normalizedModelValue = triggerDisplay.value ?? "";
  const privacyFilterActive = useMemo(
    () => isPrivacyFilterActiveForProvider(modelSelectionView, effectiveConfig?.provider),
    [effectiveConfig?.provider, modelSelectionView],
  );

  const modelTriggerDisplay = useMemo(() => {
    // Non-selected values (not selected values) / synthetic / Unavailable): Positioning the document or default “Select the model”.
    const fallbackLabel =
      triggerDisplay.placeholder ?? intl.formatMessage({ id: "chat.toolbar.model.label" });
    const providerName =
      modelSelectionView?.providers.find(
        (candidate) => candidate.providerId === effectiveConfig?.provider,
      )?.providerName ?? undefined;
    return resolveV4ModelTriggerDisplay({
      modelGroups: modelSelectGroups,
      normalizedValue: normalizedModelValue,
      fallbackLabel,
      providerId: effectiveConfig?.provider,
      providerName,
    });
  }, [
    effectiveConfig?.provider,
    intl,
    modelSelectionView,
    modelSelectGroups,
    normalizedModelValue,
    triggerDisplay.placeholder,
  ]);
  const applyModelValue = useCallback(
    (value: string) => {
      const decoded = decodeCustomModelValue(value);
      // When clicking on the draft, the model may only exist in catalog, or have been updated draft
      // intent Covered, cannot be SessionPane Again from late prewarm projection to repress.
      const sourceModel =
        effectiveConfig?.provider && effectiveConfig.model
          ? {
              provider: effectiveConfig.provider,
              model: effectiveConfig.model,
            }
          : null;
      // debug Diary (Project Modeling Disruption): Click Value + Decode the branch.
      logger.debug("[v4-toolbar] model select onValueChange", {
        value,
        decodedProviderId: decoded?.providerId ?? null,
        decodedModelName: decoded?.modelName ?? null,
        draftMode,
      });
      const selectedRegistryProvider = decoded?.providerId
        ? modelSelectionView?.providers.find(
            (candidate) => candidate.providerId === decoded.providerId,
          )
        : undefined;
      const customRecoveryEligible = isApiKeyAccess(selectedRegistryProvider?.config.access);
      if (
        configOptionsError &&
        decoded?.providerId &&
        customRecoveryEligible &&
        onRecoverCustomModelSelection
      ) {
        setRecoveryPending(true);
        void Promise.resolve(onRecoverCustomModelSelection(value, sourceModel))
          .catch((error) => {
            logger.warn("[v4-toolbar] custom provider recovery failed", {
              error: error instanceof Error ? error.message : String(error),
              providerId: decoded.providerId,
            });
          })
          .finally(() => {
            setRecoveryPending(false);
          });
        return;
      }
      if (decoded) {
        onSelectModel(decoded.providerId, decoded.modelName ?? "", sourceModel);
        return;
      }
      const slashIndex = value.indexOf("/");
      if (slashIndex > 0) {
        onSelectModel(value.slice(0, slashIndex), value.slice(slashIndex + 1), sourceModel);
        return;
      }
      // Naked model id: provider Follow the current (hosts from the latest projections).
      onSelectModel("", value, sourceModel);
    },
    [
      configOptionsError,
      displayProvider,
      draftMode,
      effectiveConfig?.model,
      effectiveConfig?.provider,
      onRecoverCustomModelSelection,
      onSelectModel,
      modelSelectionView,
      workspaceIdentity,
      workspacePath,
    ],
  );

  // Recent model + reasoning combinations and the mid-task switch warning
  // (specs/conversation-actions.md "Model picker: recent configurations and mid-task switches").
  const [recentConfigurations, setRecentConfigurations] = useState(() =>
    readRecentModelConfigurations(),
  );
  const [pendingModelSwitch, setPendingModelSwitch] = useState<{
    label: string;
    apply: () => void;
  } | null>(null);
  const availableRecentConfigurations = useMemo(() => {
    const available = new Set(
      modelSelectGroups.flatMap((group) => group.items.map((item) => item.value)),
    );
    const currentRef =
      effectiveConfig?.provider && effectiveConfig.model
        ? { providerId: effectiveConfig.provider, modelId: effectiveConfig.model }
        : null;
    return filterAvailableRecentConfigurations(
      recentConfigurations,
      (providerId, modelId) =>
        available.has(encodeCustomModelValue(providerId, modelId)) &&
        isRecentVisible({ providerId, modelId }, modelPickerVisibility, currentRef),
    );
  }, [effectiveConfig?.model, effectiveConfig?.provider, modelPickerVisibility, modelSelectGroups, recentConfigurations]);
  const recentModelItems = useMemo<ModelSelectGroupItem[]>(
    () =>
      availableRecentConfigurations.map((entry, index) => {
        const provider = modelSelectionView?.providers.find(
          (candidate) => candidate.providerId === entry.providerId,
        );
        const providerLabel = provider?.providerName?.trim() || entry.providerId;
        const resident = residentAnnotationForModel(
          modelSelectionView,
          entry.providerId,
          entry.modelId,
          residentLocalModels,
        );
        return {
          key: `recent:${entry.providerId}/${entry.modelId}/${entry.reasoningLevel ?? ""}`,
          value: `${RECENT_MODEL_VALUE_PREFIX}${index}`,
          providerLabel,
          ...(provider?.config.logo ? { providerLogo: provider.config.logo } : {}),
          ...modelDisplayNameFields(entry.modelId),
          ...(resident ? resident : {}),
          ...(entry.reasoningLevel
            ? { badgeLabel: formatReasoningLevelLabel(entry.reasoningLevel) }
            : {}),
        };
      }),
    [availableRecentConfigurations, modelSelectionView, residentLocalModels],
  );
  const handleModelValueChange = useCallback(
    (value: string) => {
      // Row 3141: choosing one model normally ends any Shift-click selection.
      if (draftMode) {
        useMultiModelSelectionStore.getState().clear(workspacePath, workspaceIdentity);
      }
      if (value.startsWith(NOT_READY_PICKER_VALUE_PREFIX)) {
        handleOpenModelProviderSettings();
        return;
      }
      const harness = harnessForPickerValue(value, harnessCatalog.result?.agents);
      if (harness) {
        if (!harness.installed) {
          toast(`${harness.title} is not installed on this computer.`, { variant: "warning" });
          return;
        }
        if (sessionId === null) {
          chooseDraftExternalAgent(workspaceKey, {
            agentId: harness.id,
            title: harness.title,
            // The model picker runs the harness in the chat's own folder; the Agent menu keeps the
            // separate-worktree choice for a new task (specs/external-agents.md).
            useWorktree: false,
          });
        } else if (useNextTurnAiStore.getState().armed) {
          // Row 3226: the agent carries out the next message only; the send switches to it and back after the turn.
          useNextTurnAiStore.getState().chooseAgent(sessionId, { id: harness.id, title: harness.title });
          toast(`${harness.title} will answer your next message only.`, { variant: "info" });
        } else {
          dispatchExternalAgentSwitch(harness);
        }
        return;
      }
      if (sessionId && useNextTurnAiStore.getState().armed) {
        const oneTurn = decodeCustomModelValue(value);
        if (oneTurn?.providerId && oneTurn.modelName) {
          // Row 3226: the model answers the next message only; the task keeps its own model.
          const label = formatModelDisplayName(oneTurn.modelName);
          const levels = levelsForModel({ providerId: oneTurn.providerId, modelId: oneTurn.modelName });
          // A model that declares reasoning levels needs one: keep the task's level when it fits, else the first.
          const reasoningLevel = effectiveConfig?.thought && levels.includes(effectiveConfig.thought) ? effectiveConfig.thought : levels[0];
          useNextTurnAiStore.getState().choose(sessionId, { providerId: oneTurn.providerId, modelId: oneTurn.modelName, label, ...(reasoningLevel ? { reasoningLevel } : {}) });
          toast(`${label} will answer your next message only.`, { variant: "info" });
          return;
        }
      }
      const sourceModel =
        effectiveConfig?.provider && effectiveConfig.model
          ? { provider: effectiveConfig.provider, model: effectiveConfig.model }
          : null;
      let next: { provider: string; model: string } | null = null;
      let apply: () => void;
      const typed = decodeTypedModelValue(value);
      const typedModel = typed ? decodeCustomModelValue(typed.modelValue) : null;
      if (typed && typedModel?.providerId && typedModel.modelName) {
        // "opus high": the model and its level in one step.
        const provider = typedModel.providerId;
        const model = typedModel.modelName;
        next = { provider, model };
        apply = () => {
          applyModelValue(typed.modelValue);
          onSelectThought(typed.level, { provider, model });
        };
      } else if (value.startsWith(RECENT_MODEL_VALUE_PREFIX)) {
        const entry =
          availableRecentConfigurations[Number(value.slice(RECENT_MODEL_VALUE_PREFIX.length))];
        if (!entry) return;
        next = { provider: entry.providerId, model: entry.modelId };
        apply = () => {
          onSelectModel(entry.providerId, entry.modelId, sourceModel);
          if (entry.reasoningLevel) {
            onSelectThought(entry.reasoningLevel, {
              provider: entry.providerId,
              model: entry.modelId,
            });
          }
        };
      } else {
        const decoded = decodeCustomModelValue(value);
        if (decoded?.providerId && decoded.modelName) {
          next = { provider: decoded.providerId, model: decoded.modelName };
        }
        apply = () => applyModelValue(value);
      }
      if (
        next &&
        shouldWarnBeforeModelSwitch({
          hasTaskHistory: !draftMode && Boolean(sessionId),
          current: effectiveConfig,
          next,
          dismissed: isModelSwitchWarningDismissed(),
        })
      ) {
        setPendingModelSwitch({ label: formatModelDisplayName(next.model), apply });
        return;
      }
      apply();
    },
    [
      levelsForModel,
      applyModelValue,
      availableRecentConfigurations,
      chooseDraftExternalAgent,
      draftMode,
      effectiveConfig,
      harnessCatalog.result?.agents,
      onSelectModel,
      onSelectThought,
      sessionId,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const draftModelThoughtOption = useMemo(
    () =>
      effectiveConfig
        ? resolveDraftModelThoughtOption(
            effectiveConfig.provider,
            effectiveConfig.model,
            modelSelectionView,
          )
        : null,
    [effectiveConfig, modelSelectionView],
  );

  // Candidates are only from the target Host of ModelSelectionView, the selected level comes only from Composer.
  const thoughtOption = useMemo<OrvletConfigOption | null>(() => {
    if (!effectiveConfig) return null;
    if (!draftModelThoughtOption) return null;
    return {
      ...draftModelThoughtOption,
      currentValue: resolveDraftThoughtCurrentValue({
        thought: effectiveConfig.thought,
        thoughtLevels: draftModelThoughtOption.options?.map((option) => option.value) ?? [],
      }),
    };
  }, [draftModelThoughtOption, effectiveConfig]);

  // Display only: a selected model with no declared reasoning level still shows the fixed
  // "Model default" state next to the model picker (specs/composer-controls.md). The real
  // thoughtOption above stays the only input to shortcuts and the data-* contract.
  const displayThoughtOption = useMemo<OrvletConfigOption | null>(
    () =>
      thoughtOption ??
      (effectiveConfig && modelSelectionView ? fixedModelDefaultThoughtOption() : null),
    [effectiveConfig, modelSelectionView, thoughtOption],
  );

  const handleThoughtValueChange = useCallback(
    (value: string) => {
      if (!effectiveConfig) return;
      if (!value.trim()) {
        // Models are controlled Select It may be leaked once when reconstructed value; It is not the user’s choice
        // If you continue to put the model intent Tagged as superseded, causes accepted The model cannot be written in the overall subgroup.
        logger.debug("[v4-toolbar] ignore synthetic empty thought change", {
          model: effectiveConfig.model,
          provider: effectiveConfig.provider,
        });
        return;
      }
      onSelectThought(value, {
        provider: effectiveConfig.provider,
        model: effectiveConfig.model,
      });
    },
    [effectiveConfig, onSelectThought],
  );

  // Ctrl+T Hot key: next time in the directory order Submission the depth of thinking.
  const handleCycleThoughtLevel = useCallback(() => {
    if (!thoughtOption || thoughtOption.type !== "select") {
      return;
    }
    const nextValue = getNextThoughtLevelValue(thoughtOption);
    if (nextValue == null) {
      return;
    }
    if (!effectiveConfig) return;
    onSelectThought(nextValue, {
      provider: effectiveConfig.provider,
      model: effectiveConfig.model,
    });
  }, [effectiveConfig, onSelectThought, thoughtOption]);

  const taskUsage = useMemo(() => {
    const contextWindow = usage?.contextWindow;
    if (!contextWindow) return null;
    return {
      used: contextWindow.usedTokens,
      size: contextWindow.maxTokens,
      ...(contextWindow.cache ? { cache: contextWindow.cache } : {}),
      ...(contextWindow.breakdown ? { breakdown: contextWindow.breakdown } : {}),
      autoCompactThresholdTokens: contextWindow.autoCompactThresholdTokens,
    };
  }, [usage?.contextWindow]);
  // The toolbar hot key has been converted to the command table command: tooltip Quick key text to read the validation table,
  // After switching, the button suggests to follow immediately (not to use hard-coded document).
  const modelShortcutLabel = useShortcutCommandLabel("openModelMenu");
  const thoughtShortcutLabel = useShortcutCommandLabel("cycleThoughtLevel");
  const isModelOptionLocked = useCallback(() => false, []);

  // Keyboard Heat (Old) useToolbarShortcutBindings): Ctrl+M Open the model menu Ctrl+T Circular thinking depth.
  // The Circle ( Ctrl+Shift+M)by V4ComposerModeSwitch It is separated ( modeOption in his place).
  // Models remain empty is normal to be selected, including existing sessions; it is not possible to hide the re-selected entrance because there is no selected model.
  // When there are optional groups it is shown normally; when there are no groups but there are "Manage Models" entries it is also shown, to avoid the user's zero-model entry.
  const modelMenuVisible = modelSelectGroups.length > 0 || showManageModelsAction;
  const providerSubmenuClassName = undefined;
  // Row 3141: Shift-click selection exists only in a new-task draft. It never changes the model
  // picker of an existing task and it is not persisted.
  const multiSelectionKey = multiModelSelectionKey(workspacePath, workspaceIdentity);
  const multiSelection = useMultiModelSelectionStore(
    (state) => state.byWorkspaceKey[multiSelectionKey] ?? EMPTY_MULTI_SELECTION,
  );
  const multiSelectionActive = draftMode && multiSelection.length >= 2;
  useToolbarShortcutBindings({
    hasAnyOption: Boolean(modelOption) || Boolean(thoughtOption),
    toolbarDisabled: disabled || recoveryPending,
    modelMenuDisabled: disabled || recoveryPending || !modelMenuVisible,
    modelOption,
    thoughtOption: thoughtOption ?? undefined,
    onOpenModelMenu: handleOpenModelMenuShortcut,
    onCycleThoughtLevel: handleCycleThoughtLevel,
    onCycleSessionMode: noop,
  });
  // specs/scoped-models.md "Model cycling": ⌃. / the backward binding switch among the cycle list.
  useModelCycleShortcut({
    anchorRef: modelCycleAnchorRef,
    disabled: disabled || recoveryPending,
    modelSelectionView,
    current:
      effectiveConfig?.provider && effectiveConfig.model
        ? {
            provider: effectiveConfig.provider,
            model: effectiveConfig.model,
            ...(effectiveConfig.thought ? { thought: effectiveConfig.thought } : {}),
          }
        : null,
    onSelectModel,
    onSelectThought,
  });

  return (
    <>
      {/*
        e2e The Contract ( TID_V4_MODEL_CONFIG):Composer/usage The state data-* The characteristic point.
        Trans-model switching will actively eliminate the source model thought;The controls are now visible according to the target model
        Option Spec Show default archives, but the old point is still exposed to empty original projections. data-thought Must be with the user
        The controlled values that are actually seen are consistent and cannot be reintroduced into a draft state.
      */}
      <span
        ref={modelCycleAnchorRef}
        data-testid={TID_V4_MODEL_CONFIG}
        data-source={effectiveConfig || draftConfig?.mode ? "composer" : ""}
        data-provider={effectiveConfig?.provider ?? ""}
        data-model={effectiveConfig?.model ?? ""}
        data-thought={
          thoughtOption?.type === "select"
            ? String(thoughtOption.currentValue ?? "")
            : (effectiveConfig?.thought ?? "")
        }
        data-thought-levels={
          thoughtOption?.type === "select"
            ? (thoughtOption.options ?? []).map((option) => option.value).join(",")
            : ""
        }
        data-mode={draftConfig?.mode ?? ""}
        data-plan-enabled={draftConfig?.planEnabled ?? false}
        data-usage-used={usage?.contextWindow?.usedTokens ?? ""}
        data-usage-max={usage?.contextWindow?.maxTokens ?? ""}
        className="hidden"
      />
      {modelSelectionState.status === "error" && modelSelectionReload ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-ui-sm text-destructive"
          onClick={modelSelectionReload}
        >
          {intl.formatMessage({ id: "chat.toolbar.model.loadFailedRetry" })}
        </Button>
      ) : modelSelectionState.status === "unavailable" ? (
        <span className="px-2 text-ui-sm text-foreground-subtle">
          {intl.formatMessage({
            id:
              modelSelectionState.reason === "remote-waiting"
                ? "chat.toolbar.model.remoteWaiting"
                : "chat.toolbar.model.targetMissing",
          })}
        </span>
      ) : modelMenuVisible &&
        modelListLoaded &&
        modelSelectGroups.length === 0 &&
        !normalizedModelValue &&
        showManageModelsAction &&
        modelSelectionState.status === "ready" ? (
        <span ref={modelTriggerRef} className="inline-flex shrink-0">
          <Button
            type="button"
            variant={modelSetupBannerVisible ? "ghost" : "default"}
            size="default"
            disabled={disabled || recoveryPending}
            data-testid="composer-setup-model"
            className={
              modelSetupBannerVisible
                ? "composer-model-trigger h-7 gap-1.5 px-2 text-ui-sm font-medium text-foreground-subtle hover:text-foreground"
                : "composer-model-trigger h-7 gap-1.5 px-2.5 text-ui-sm font-medium"
            }
            onClick={handleOpenModelProviderSettings}
          >
            {intl.formatMessage({ id: "chat.toolbar.model.setUpModel" })}
          </Button>
        </span>
      ) : modelMenuVisible ? (
        <ModelConfigSelect
          modelGroups={pickerModelGroups}
          normalizedValue={normalizedModelValue}
          triggerLabel={modelTriggerDisplay.fullLabel}
          triggerLabelPrefix={modelTriggerDisplay.providerPrefix}
          triggerLabelValue={modelTriggerDisplay.modelLabel}
          triggerLabelValueClassName="font-sans font-medium text-ui-sm text-foreground"
          triggerLabelPrefixClassName="composer-provider-prefix hidden text-ui-sm text-foreground-subtle @2xl/composer:inline group-data-[composer-provider-compact=true]/toolbar:hidden"
          showManageModelsAction={showManageModelsAction}
          footerActions={getMoreModelsFooter}
          manageModelsLabel={manageModelsLabel}
          onManageModels={handleOpenModelProviderSettings}
          lockReasonMessage={intl.formatMessage({
            id: "chat.toolbar.modelSwitch.lockedByRunningTask",
          })}
          isItemLocked={isModelOptionLocked}
          onValueChange={handleModelValueChange}
          disabled={disabled || recoveryPending || modelSelectionState.status !== "ready"}
          tooltipTitle={modelTriggerDisplay.fullLabel}
          shortcutLabel={modelShortcutLabel}
          triggerRef={modelTriggerRef}
          open={activeConfigPicker === "model"}
          onOpenChange={handleModelPickerOpenChange}
          openRequestKey={modelMenuOpenRequestKey}
          indicatorClassName="group-data-[composer-model-icon=true]/toolbar:hidden"
          triggerLabelClassName={`min-w-0 text-left ${normalizedModelValue ? "font-mono" : "font-sans"} group-data-[composer-model-icon=true]/toolbar:hidden [&>span]:max-w-full [&>span>span]:block [&>span>span]:truncate`}
          // Stacked (narrow) rows: the model label truncates so Thinking, Options, Dictate and Send
          // keep their own space instead of being overlapped (specs/composer-controls.md).
          triggerClassName="composer-model-trigger max-w-[var(--composer-model-max-width,20rem)] gap-1 px-1 group-data-[composer-stacked=true]/toolbar:min-w-0 group-data-[composer-stacked=true]/toolbar:shrink text-ui-sm text-foreground-subtle hover:text-foreground group-data-[composer-model-icon=true]/toolbar:size-7 group-data-[composer-model-icon=true]/toolbar:p-0 group-data-[composer-model-icon=true]/toolbar:gap-0 group-data-[composer-model-icon=true]/toolbar:justify-center"
          triggerIconClassName="inline-flex"
          focusSelectorOnClose={V4_COMPOSER_INPUT_SELECTOR}
          providerSubmenuClassName={providerSubmenuClassName}
          leadingItems={recentModelItems}
          leadingItemsLabel={intl.formatMessage({ id: "chat.toolbar.model.recent" })}
          enableSearch
          initialSearchQuery={modelPickerInitialSearch}
          levelsFor={levelsForModel}
          {...(draftMode
            ? {
                multiSelectValues: multiSelection,
                multiSelectHint:
                  multiSelection.length >= 2
                    ? "Shift-click to add or remove models. Send starts one task for each."
                    : "Shift-click models to start one task for each.",
                onMultiSelectToggle: (value: string) => {
                  const store = useMultiModelSelectionStore.getState();
                  const selectedNow = store.selectionFor(workspacePath, workspaceIdentity);
                  // A model that cannot complete a task binding is never added; removal stays possible.
                  if (
                    !selectedNow.includes(value) &&
                    buildFanOutModelEntries(modelSelectionView, [value]).entries.length === 0
                  ) {
                    toast("That model cannot start a task. Choose an available model.");
                    return;
                  }
                  store.gesture({
                    workspacePath,
                    ...(workspaceIdentity ? { workspaceIdentity } : {}),
                    currentModelValue: normalizedModelValue,
                    clickedValue: value,
                    shift: true,
                  });
                },
              }
            : {})}
        />
      ) : null}
      {pendingNextTurn ? (
        <button
          type="button"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/60 px-1.5 text-ui-xs text-foreground-subtle hover:text-foreground"
          title="Click to answer the next message with the task's own model again"
          data-testid="composer-next-turn-ai"
          onClick={() => sessionId && useNextTurnAiStore.getState().clear(sessionId)}
        >
          {`Next turn: ${"label" in pendingNextTurn ? pendingNextTurn.label : pendingNextTurn.title}`}
        </button>
      ) : null}
      {multiSelectionActive ? (
        <button
          type="button"
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border/60 px-1.5 text-ui-xs text-foreground-subtle hover:text-foreground"
          title="Clear the selected models"
          data-testid="composer-multi-model-count"
          onClick={() =>
            useMultiModelSelectionStore.getState().clear(workspacePath, workspaceIdentity)
          }
        >
          <span data-multi-model-count={multiSelection.length}>
            {multiSelection.length} models
          </span>
          <X className="size-3" aria-hidden="true" />
        </button>
      ) : null}
      {privacyFilterActive ? <ComposerPrivacyFilterBadge /> : null}
      {sessionId === null ? <ComposerMachineChip workspaceKey={workspaceKey} /> : null}
      <ModelSwitchWarningDialog
        open={pendingModelSwitch !== null}
        targetLabel={pendingModelSwitch?.label ?? ""}
        onCancel={() => setPendingModelSwitch(null)}
        onConfirm={(dontShowAgain) => {
          if (dontShowAgain) dismissModelSwitchWarning();
          const pending = pendingModelSwitch;
          setPendingModelSwitch(null);
          pending?.apply();
        }}
      />
      {displayThoughtOption ? (
        <ThoughtLevelCycleControl
          interactionMode="slider"
          modelDefaultLevel={displayThoughtOption.options?.at(-1)?.value}
          indicatorClassName="hidden @xl/composer:block"
          triggerClassName="px-1 text-ui-sm text-foreground-subtle hover:text-foreground @max-sm/composer:size-7 @max-sm/composer:justify-center @max-sm/composer:p-0"
          option={displayThoughtOption}
          onValueChange={handleThoughtValueChange}
          disabled={disabled || recoveryPending}
          intl={intl}
          provider={displayProvider}
          shortcutLabel={thoughtShortcutLabel}
          triggerRef={thoughtTriggerRef}
          open={activeConfigPicker === "thought"}
          onOpenChange={handleThoughtPickerOpenChange}
          restoreFocusSelector={V4_COMPOSER_INPUT_SELECTOR}
        />
      ) : null}
      {/* Control grouping (specs/composer-controls.md): secondary controls live in the Options
          popover — the composer's own (passed in), its context window meter, plus this toolbar's
          context usage, processing tier and account. Each keeps its existing owner and command path. */}
      <V4ComposerOptions disabled={disabled || recoveryPending}>
        {optionsControls}
        <ComposerOptionsSection title="Context & account">
        {contextWindowControl ? (
          <ComposerOptionsRow label="Context window" slotClassName={COMPOSER_OPTIONS_TOOLBAR_VARIANT_SLOT}>
            {contextWindowControl}
          </ComposerOptionsRow>
        ) : null}
        <ComposerOptionsRow label="Context usage">
          <ChatContextUsage
            taskUsage={taskUsage}
            selectedProvider={displayProvider}
            intl={intl}
            locale={locale}
            onSendCompressionCommand={onSendCompressionCommand}
            compressionDisabled={disabled || recoveryPending}
            costFooter={
              sessionId ? (
                <ComposerTaskCostFooter
                  workspacePath={workspacePath}
                  workspaceIdentity={workspaceIdentity}
                  taskId={sessionId}
                  refreshKey={usage?.cumulative}
                />
              ) : undefined
            }
          />
        </ComposerOptionsRow>
        <ComposerOptionsRow
          label="Processing tier"
          detail={
            serviceTierSelection === "priority"
              ? "Priority"
              : serviceTierSelection === "flex"
                ? "Flex"
                : serviceTierSelection === "default"
                  ? "Default"
                  : "Provider"
          }
        >
          {onServiceTierSelectionChange ? (
            <V4ComposerFastModeToggle
              selection={serviceTierSelection}
              choices={taskTierChoices}
              disabled={disabled || recoveryPending}
              onSelectionChange={onServiceTierSelectionChange}
            />
          ) : null}
        </ComposerOptionsRow>
        <ComposerOptionsRow label="Account">
          {sessionId && !draftMode && selectedTierProvider ? (
            <V4ComposerAccountPicker
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              taskId={sessionId}
              providerId={selectedTierProvider.providerId}
              refreshKey={modelSelectionView?.revision}
              disabled={disabled || recoveryPending}
            />
          ) : null}
        </ComposerOptionsRow>
        </ComposerOptionsSection>
      </V4ComposerOptions>
    </>
  );
}

export const V4ComposerModelControls = memo(V4ComposerModelControlsImpl);
