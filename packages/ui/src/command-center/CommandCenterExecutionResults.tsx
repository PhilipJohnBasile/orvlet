// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Command Center UI sections for switching the active conversation's model, switching reasoning
 * depth, and managing local Orvlet Engine models (specs/command-palette-actions.md).
 *
 * Read-only on open: reads `getOrvletEngineState()` once and only reads `listOrvletEngineModels(false)`
 * if the engine is already running — never auto-starting a stopped engine passively.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { BrainIcon, CpuIcon, PlayIcon, SquareIcon } from "lucide-react";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared";
import { normalizeModelPickerVisibility } from "@orvlet/shared/model-picker-visibility";
import { CommandEmpty, CommandGroup, CommandItem, CommandShortcut } from "@/components/ui/command.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { HighlightedMatchText } from "@/quickpick/HighlightedMatchText.js";
import { quickPickItemClassName, quickPickMetadataClassName } from "@/quickpick/quickPickStyles.js";
import { readV4ComposerDraft, V4_DRAFT_SCOPE_ROOT } from "@/v4/composer/composerDraftStore.js";
import {
  buildCommandCenterExecutionActions,
  executeCommandCenterEngineAction,
  executeCommandCenterModelAction,
  executeCommandCenterThoughtAction,
  filterCommandCenterExecutionActions,
  resolveCommandCenterActiveSelection,
  type CommandCenterEngineAction,
  type CommandCenterExecutionActions,
  type CommandCenterModelAction,
  type CommandCenterThoughtAction,
} from "@/command-center/commandCenterExecutionActions.js";

const EXECUTION_SEARCH_LIMIT = 4;

export interface CommandCenterExecutionState {
  readonly filtered: CommandCenterExecutionActions;
  readonly hasAnyResults: boolean;
  readonly runModel: (action: CommandCenterModelAction) => void;
  readonly runThought: (action: CommandCenterThoughtAction) => void;
  readonly runEngine: (action: CommandCenterEngineAction) => void;
}

export function useCommandCenterExecutionState(params: {
  open: boolean;
  workspaceAbsPath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  activeTaskId?: string | null;
  query: string;
  onClose: () => void;
  onRememberSearch?: () => void;
}): CommandCenterExecutionState {
  const {
    open,
    workspaceAbsPath,
    workspaceIdentity,
    remoteSessionId,
    activeTaskId,
    query,
    onClose,
    onRememberSearch,
  } = params;
  const workspaceKey = workspaceIdentity?.trim() || workspaceAbsPath;
  const optionalServices = useOptionalServices();
  const providerSettingsService = optionalServices?.providerSettingsService ?? null;
  const settingsSnapshot = useOptionalSettingsSnapshot();
  const modelPickerVisibility = useMemo(
    () => normalizeModelPickerVisibility(settingsSnapshot?.modelPickerVisibility),
    [settingsSnapshot?.modelPickerVisibility],
  );

  const draftSelection = useMemo(() => {
    if (!open || !workspaceAbsPath) return null;
    const scopeId = activeTaskId ?? V4_DRAFT_SCOPE_ROOT;
    return readV4ComposerDraft(workspaceAbsPath, workspaceIdentity, scopeId)?.modelSelection ?? null;
  }, [activeTaskId, open, workspaceAbsPath, workspaceIdentity]);

  const modelSelectionRead = useModelSelectionView(
    open ? workspaceAbsPath : null,
    remoteSessionId,
    workspaceIdentity,
    undefined,
    open && workspaceKey ? { selection: draftSelection, workspaceKey } : undefined,
  );
  const modelSelectionView =
    open && modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;

  const [engineState, setEngineState] = useState<OrvletEngineSupervisorState | null>(null);
  const [installedEngineModels, setInstalledEngineModels] = useState<readonly OrvletEngineModel[]>([]);
  const isLocalWorkspace = !remoteSessionId;

  useEffect(() => {
    if (!open || !providerSettingsService || !isLocalWorkspace) {
      setEngineState(null);
      setInstalledEngineModels([]);
      return;
    }
    let cancelled = false;
    void providerSettingsService
      .getOrvletEngineState()
      .then((state) => {
        if (cancelled) return;
        setEngineState(state);
        // Never auto-start a stopped engine passively when opening Command Center.
        if (state.process === "running") {
          void providerSettingsService
            .listOrvletEngineModels(false)
            .then((models) => {
              if (!cancelled) setInstalledEngineModels(models);
            })
            .catch(() => {
              if (!cancelled) setInstalledEngineModels([]);
            });
        } else {
          setInstalledEngineModels([]);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setEngineState(null);
          setInstalledEngineModels([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isLocalWorkspace, open, providerSettingsService]);

  const activeSelection = useMemo(
    () => resolveCommandCenterActiveSelection(modelSelectionView, draftSelection),
    [draftSelection, modelSelectionView],
  );

  const allActions = useMemo(
    () =>
      open
        ? buildCommandCenterExecutionActions({
            modelSelectionView,
            modelPickerVisibility,
            activeSelection,
            engineState,
            installedEngineModels,
            canSwitchConversationModel: Boolean(workspaceKey),
            canManageLocalEngine: isLocalWorkspace,
            query,
          })
        : { models: [], thoughts: [], engine: [] },
    [
      activeSelection,
      engineState,
      installedEngineModels,
      isLocalWorkspace,
      modelPickerVisibility,
      modelSelectionView,
      open,
      query,
      workspaceKey,
    ],
  );

  const filtered = useMemo(
    () => filterCommandCenterExecutionActions(allActions, query),
    [allActions, query],
  );

  const runModel = useCallback(
    (action: CommandCenterModelAction) => {
      if (!workspaceKey) return;
      onRememberSearch?.();
      onClose();
      executeCommandCenterModelAction({ workspaceKey, action });
    },
    [onClose, onRememberSearch, workspaceKey],
  );

  const runThought = useCallback(
    (action: CommandCenterThoughtAction) => {
      if (!workspaceKey) return;
      onRememberSearch?.();
      onClose();
      executeCommandCenterThoughtAction({ workspaceKey, action });
    },
    [onClose, onRememberSearch, workspaceKey],
  );

  const runEngine = useCallback(
    (action: CommandCenterEngineAction) => {
      if (!providerSettingsService) return;
      onRememberSearch?.();
      onClose();
      void executeCommandCenterEngineAction({
        service: providerSettingsService,
        action,
        notify: (message, options) => toast(message, options),
      }).catch((error) => {
        logger.warn("[CommandCenter] Local engine command failed", { actionId: action.id, error });
      });
    },
    [onClose, onRememberSearch, providerSettingsService],
  );

  const hasAnyResults =
    filtered.models.length > 0 || filtered.thoughts.length > 0 || filtered.engine.length > 0;

  return { filtered, hasAnyResults, runModel, runThought, runEngine };
}

export function CommandCenterExecutionResults({
  state,
  query,
  mode,
  showEmpty = false,
}: {
  state: CommandCenterExecutionState;
  query: string;
  /** `models-scope`: uncapped full list; `search`: compact inline matches; `commands-default`: active quick controls. */
  mode: "models-scope" | "search" | "commands-default";
  showEmpty?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const { filtered, runModel, runThought, runEngine } = state;

  const thoughts =
    mode === "models-scope"
      ? filtered.thoughts
      : mode === "search"
        ? filtered.thoughts.slice(0, EXECUTION_SEARCH_LIMIT)
        : [];
  const models =
    mode === "models-scope"
      ? filtered.models
      : mode === "search"
        ? filtered.models.slice(0, EXECUTION_SEARCH_LIMIT)
        : [];
  const engine =
    mode === "models-scope"
      ? filtered.engine
      : mode === "search"
        ? filtered.engine.slice(0, EXECUTION_SEARCH_LIMIT)
        : filtered.engine.filter((item) => item.kind === "engine-unload");

  const empty = thoughts.length === 0 && models.length === 0 && engine.length === 0;
  if (empty) {
    if (!showEmpty) return null;
    return (
      <CommandEmpty className="px-4 py-6 text-foreground-subtle">
        {intl.formatMessage({ id: "commandCenter.empty.models" })}
      </CommandEmpty>
    );
  }

  return (
    <>
      {thoughts.length > 0 ? (
        <CommandGroup
          heading={intl.formatMessage({ id: "commandCenter.section.reasoning" })}
          data-testid="command-center-reasoning"
        >
          {thoughts.map((action) => (
            <CommandItem
              key={action.id}
              value={`${action.id} Reasoning: ${action.label} ${action.modelLabel}`}
              aria-current={action.isCurrent ? "true" : undefined}
              className={quickPickItemClassName}
              data-testid={`command-center-thought-${action.level}`}
              onSelect={() => runThought(action)}
            >
              <BrainIcon className="size-3.5 shrink-0 text-foreground-subtle" />
              <span className="min-w-0 flex-1 truncate">
                <HighlightedMatchText text={`Reasoning: ${action.label}`} query={query} />
              </span>
              <CommandShortcut className={quickPickMetadataClassName}>
                {action.isCurrent ? `Current · ${action.modelLabel}` : action.modelLabel}
              </CommandShortcut>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null}

      {models.length > 0 ? (
        <CommandGroup
          heading={intl.formatMessage({ id: "commandCenter.section.models" })}
          data-testid="command-center-models"
        >
          {models.map((action) => {
            const label = action.reasoningLabel
              ? `${action.name} · ${action.reasoningLabel}`
              : action.name;
            return (
              <CommandItem
                key={action.id}
                value={`${action.id} ${label} ${action.providerLabel}`}
                aria-current={action.isCurrent ? "true" : undefined}
                className={quickPickItemClassName}
                data-testid={`command-center-model-${action.providerId}-${action.modelId}`}
                onSelect={() => runModel(action)}
              >
                <CpuIcon className="size-3.5 shrink-0 text-foreground-subtle" />
                <span className="min-w-0 flex-1 truncate">
                  <HighlightedMatchText text={label} query={query} />
                </span>
                {action.resident ? (
                  <span
                    className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success/10 px-1.5 py-0.5 text-ui-xs font-medium text-success"
                    title={action.resident.residentTitle}
                    data-testid="command-center-model-loaded"
                  >
                    <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                    {action.resident.residentLabel}
                  </span>
                ) : null}
                <CommandShortcut className={quickPickMetadataClassName}>
                  {action.isCurrent ? `Current · ${action.providerLabel}` : action.providerLabel}
                </CommandShortcut>
              </CommandItem>
            );
          })}
        </CommandGroup>
      ) : null}

      {engine.length > 0 ? (
        <CommandGroup
          heading={intl.formatMessage({ id: "commandCenter.section.localEngine" })}
          data-testid="command-center-engine"
        >
          {engine.map((action) => {
            const title =
              action.kind === "engine-unload"
                ? "Unload local model"
                : `Load local model: ${action.modelName}`;
            const Icon = action.kind === "engine-unload" ? SquareIcon : PlayIcon;
            return (
              <CommandItem
                key={action.id}
                value={`${action.id} ${title} ${action.subtitle}`}
                className={quickPickItemClassName}
                data-testid={`command-center-${action.kind}`}
                onSelect={() => runEngine(action)}
              >
                <Icon className="size-3.5 shrink-0 text-foreground-subtle" />
                <span className="min-w-0 flex-1 truncate">
                  <HighlightedMatchText text={title} query={query} />
                </span>
                <CommandShortcut className={quickPickMetadataClassName}>
                  {action.subtitle}
                </CommandShortcut>
              </CommandItem>
            );
          })}
        </CommandGroup>
      ) : null}
    </>
  );
}
