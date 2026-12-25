import {
  applyComposerPermissionGrant,
  seedComposerDraftMode,
} from "@/v4/composer/composerPermissionGrant.js";
/* eslint-disable max-lines -- The Composer draft owner also owns recipient selection, the original text and the submission lifecycle, keeping a single state boundary. */
// The Composer model/selection draft shares the same scope as the original text; the Session provides only one initialized seed.
// Clicking the menu saves the immediate render intent; Prewarm and Submission only consume it and do not overwrite it in reverse.
//
// The workspace presentation layer only provides mode and slash commands; model candidates, capabilities and preference values
// Unified by the target host's ModelSelectionView.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isOrvletAgentProvider, ORVLET_AGENT_PROVIDER, resolveExecutionState } from "@orvlet/shared";
import { applyComposerPlanTransition } from "@/v4/composer/composerPlanTransition.js";
import type {
  OrvletConfigOption,
  ModelSelection,
  OrvletProvider,
  OrvletSlashCommand,
} from "@orvlet/shared";
import type {
  SessionConfigState,
  TaskServiceTierSelection,
} from "@orvlet/shared/orvlet-protocol-v4";
import type { IModelSelectionService } from "@orvlet/services";
import { completeNewModelSelection } from "@orvlet/provider";
import {
  useModelSelectionServiceView,
  type ModelSelectionRead,
} from "@/hooks/useModelSelectionView.js";
import { useExtensionModelProviders } from "@/hooks/useExtensionModelProviders.js";
import { withExtensionModelProviders } from "@/lib/extensionModelSelection.js";
import { submissionModeSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { prepareWorkspaceWithOrvletSessionService } from "@/hooks/useWorkspacePrepare.js";
import { useOrvletSessionService } from "@/hooks/useOrvletSessionService.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { parseModelPickerValue } from "@/lib/orvletSessionProjection.js";
import { initializeNewTaskDraft } from "@/v4/composer/newTaskDraft.js";
import { resolveDraftInitialModelSelection } from "@/lib/composerRecent.js";
import {
  clearV4ComposerDraft,
  persistV4ComposerDraft,
  readV4ComposerDraft,
  V4_DRAFT_SCOPE_ROOT,
  type V4ComposerDraft,
} from "@/v4/composer/composerDraftStore.js";
import { resolveAppFollowupMode } from "@/v4/composer/followupModeSettings.js";
import { logger } from "@/logger.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";

/** In-flight list (per workspaceKey): draft, existing session and strict modes are deduplicated to share one RPC. */
const workspaceCatalogHydrationFlights = new Map<string, Promise<void>>();

function applyDraftModelSelection(
  current: Partial<SessionConfigState>,
  model: ModelSelection,
): Partial<SessionConfigState> {
  const next = {
    ...current,
    modelSelection: {
      providerId: model.providerId,
      modelId: model.modelId,
      ...(model.options ? { options: { ...model.options } } : {}),
    },
    provider: model.providerId,
    model: model.modelId,
  };
  // thought is the model's attached configuration. When switching models, retaining the source thought will set the barrier before starting.
  // Once the target model has been switched successfully, treat it as "already switched to that model"; writing it again must first clear it.
  delete next.thought;
  return next;
}

function shouldHydrateWorkspaceCatalog(params: {
  configOptions: readonly OrvletConfigOption[];
  sessionId: string | null;
  slashCommands: readonly OrvletSlashCommand[];
}): boolean {
  const hasModePresentation = params.configOptions.some(
    (option) => option.category === "mode" && option.type === "select",
  );
  // slashCommands belong to the workspace identity and are never restored from a session projection.
  // Therefore, when an existing session's directory is empty, it must also be hydrated independently; the mode directory is no longer indirectly provided by the model directory.
  return params.slashCommands.length === 0 || !hasModePresentation;
}

interface DraftConfigControl {
  modelSelectionRead: ModelSelectionRead;
  /** Renders the next submission; the Session provides seeds only at first scope initialization. */
  draftConfig: Partial<SessionConfigState>;
  /** The selected draft config (partial); carried by buildDraftCreateConfigPayload at createSession time. */
  draftConfigRef: React.RefObject<Partial<SessionConfigState>>;
  /** Config frozen at the current draft's initialization lifecycle; used only during prewarm/createSession construction. */
  resolveInitialDraftConfig: () => Partial<SessionConfigState> | undefined;
  composerDraft: V4ComposerDraft;
  updateComposerContent: (
    content: Pick<V4ComposerDraft, "text" | "editorStateJson" | "mention">,
  ) => void;
  replaceComposerDraft: (draft: Omit<V4ComposerDraft, "updatedAt">) => void;
  /** After the new task is accepted, complete the transition from the current task root draft to the real Session scope. */
  promoteComposerDraft: (createdSessionId: string) => void;
  /** The original intent is captured before submission; the return function is called only after authoritative acceptance. */
  captureAcceptedModelSelection: (
    selection: ModelSelection,
    expectedSelection?: ModelSelection,
  ) => () => void;
  handleDraftSelectModel: (modelProvider: string, model: string) => void;
  handleDraftSelectThought: (thought: string) => void;
  handleDraftSwitchMode: (mode: string) => void;
  handleDraftSetFastMode: (enabled: boolean) => void;
  handleDraftSetTaskServiceTier: (selection: TaskServiceTierSelection) => void;
}

export function useDraftConfigControl(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  provider?: OrvletProvider;
  /** Session toggle reads the matching scope; when there is no selection, it must be preserved. */
  sessionId: string | null;
  /** Unsent split panes keep their own in-memory draft; the primary retains legacy persistence. */
  localDraftScopeId?: string;
  /** Only matches the current Session The first projection can be used as a initialization; null It says it has not yet been completed. */
  sessionConfig?: Partial<SessionConfigState> | null;
  /** provider registry has passed renderer readiness The door is allowed to lift Agent. */
  agentStartupAllowed?: boolean;
  modelSelectionService: IModelSelectionService | null;
}): DraftConfigControl {
  const {
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    localDraftScopeId,
    sessionConfig,
    agentStartupAllowed = true,
    modelSelectionService,
  } = params;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const displayProvider = provider ?? ORVLET_AGENT_PROVIDER;
  const orvletSessionService = useOrvletSessionService(workspacePath, null, workspaceIdentity);
  const { settings: sharedSettings } = useSettings();
  const appFollowupMode = resolveAppFollowupMode(sharedSettings);
  const scopeId = sessionId ?? (localDraftScopeId?.trim() || V4_DRAFT_SCOPE_ROOT);
  const transientDraft = sessionId === null && scopeId !== V4_DRAFT_SCOPE_ROOT;
  const scopeKey = JSON.stringify([workspaceKey, scopeId]);
  const loadedScope = useMemo(
    () => ({
      scopeKey,
      draft: (!transientDraft ? readV4ComposerDraft(workspacePath, workspaceIdentity, scopeId) : null) ?? {
        text: "",
        updatedAt: 0,
      },
    }),
    [scopeKey, transientDraft],
  );
  const [storedState, setStoredState] = useState(loadedScope);
  let currentState = storedState.scopeKey === scopeKey ? storedState : loadedScope;
  let draft = currentState.draft;
  const hostModelSelectionRead = useModelSelectionServiceView(
    modelSelectionService,
    true,
    "remote-waiting",
    {
      selection: draft.modelSelection ?? null,
      workspaceKey,
    },
  );
  // Allowed extension model providers of this workspace join the composer's own view after the
  // Host's providers (specs/extensions-model-providers.md, "Where the models are offered").
  const extensionModelProviders = useExtensionModelProviders({
    workspacePath,
    workspaceIdentity: workspaceIdentity ?? null,
    // Reading them may start the workspace's agent, which waits for the startup gate.
    enabled: isOrvletAgentProvider(displayProvider) && agentStartupAllowed,
  });
  // Keyed on the Host's state and reload (stable between renders), so the view keeps its identity.
  const draftModelSelection = draft.modelSelection;
  const hostModelSelectionState = hostModelSelectionRead.state;
  const reloadHostModelSelection = hostModelSelectionRead.reload;
  const modelSelectionRead = useMemo<ModelSelectionRead>(() => {
    const state = hostModelSelectionState;
    if (state.status !== "ready" || extensionModelProviders.length === 0) {
      return { state, reload: reloadHostModelSelection };
    }
    return {
      state: {
        status: "ready",
        view: withExtensionModelProviders(state.view, extensionModelProviders, draftModelSelection ?? null),
      },
      reload: reloadHostModelSelection,
    };
  }, [draftModelSelection, extensionModelProviders, hostModelSelectionState, reloadHostModelSelection]);
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  const initializeAsNewTask = sessionId === null || draft.initializeFromNewTask === true;
  if (!draft.mode && (initializeAsNewTask ? modelSelectionView !== null : sessionConfig != null)) {
    // Recent It is the initial intention, not the old Provider Whether still deleted in the candidate; the next entry to read
    // By the same analysis entrance to the corresponding previous account, or temporarily left empty. otherwise, the cold start will overcome the unified account corresponding rules.
    // mode It is initialized: the free choice given by history recovery is also determined by the result, followed by Snapshot not to fill.
    // A seeded draft never starts in Full access: the user did not choose it in this draft scope.
    // An unconsumed Full access grant of this same task is applied right below instead.
    draft =
      initializeAsNewTask && modelSelectionView
        ? initializeNewTaskDraft(draft, workspacePath, workspaceIdentity, modelSelectionView)
        : {
            ...draft,
            mode: seedComposerDraftMode(sessionConfig?.mode),
            planEnabled: resolveExecutionState(sessionConfig ?? {}).planEnabled,
            modelSelection: sessionConfig?.modelSelection,
          };
  }
  // A new task seeded before any model existed has no model. Once the user adds one, show the Host's
  // preferred selection (their default model) instead of an empty picker.
  if (initializeAsNewTask && draft.mode && !draft.modelSelection && modelSelectionView) {
    const seeded = resolveDraftInitialModelSelection(modelSelectionView, null).selection;
    if (seeded) draft = { ...draft, modelSelection: seeded };
  }
  if (sessionConfig) {
    draft = applyComposerPlanTransition(draft, sessionConfig.planTransition);
    draft = applyComposerPermissionGrant(draft, sessionConfig);
  }
  if (draft !== currentState.draft) currentState = { ...currentState, draft };
  if (currentState !== storedState) setStoredState(currentState);
  const stateRef = useRef(currentState);
  stateRef.current = currentState;
  // Reasons: according to revision Clearing the draft would permanently turn temporary unavailability into an empty selection. Only derive the current result here;
  // The original text/Automatic mode continues to be saved draft The original intention; read not ready, retain display, submitted by View The door is blocked.
  const effectiveSelection = modelSelectionView
    ? (modelSelectionView.effectiveSelection ?? undefined)
    : draft.modelSelection;
  const draftConfig = useMemo<Partial<SessionConfigState>>(
    () => ({
      mode: draft.mode,
      planEnabled: draft.planEnabled ?? false,
      fastMode: draft.fastMode ?? false,
      serviceTierSelection: draft.serviceTierSelection,
      modelSelection: effectiveSelection,
      provider: effectiveSelection?.providerId ?? "",
      model: effectiveSelection?.modelId ?? "",
      thought: effectiveSelection?.options?.reasoningLevel ?? "",
    }),
    [draft.mode, draft.planEnabled, draft.fastMode, draft.serviceTierSelection, effectiveSelection],
  );
  const draftConfigRef = useRef(draftConfig);
  draftConfigRef.current = draftConfig;
  const lastPersistedDraftRef = useRef<V4ComposerDraft | null>(null);
  useEffect(() => {
    if (
      !transientDraft &&
      (draft.mode || draft.initializeFromNewTask) &&
      draft !== lastPersistedDraftRef.current &&
      stateRef.current.draft === draft &&
      stateRef.current.scopeKey === scopeKey
    ) {
      persistV4ComposerDraft(workspacePath, workspaceIdentity, scopeId, draft);
      lastPersistedDraftRef.current = draft;
    }
  }, [draft, scopeKey, transientDraft]);
  const updateComposerDraft = useCallback(
    (update: (current: V4ComposerDraft) => V4ComposerDraft) => {
      // previous scope The delayed editor feedback cannot be written in the newly changed session.
      if (stateRef.current.scopeKey !== scopeKey) return;
      const previous = stateRef.current.draft;
      const next = update(previous);
      const nextState = { ...stateRef.current, draft: next };
      stateRef.current = nextState;
      const selection =
        next.modelSelection === previous.modelSelection
          ? draftConfigRef.current.modelSelection
          : next.modelSelection;
      draftConfigRef.current = {
        mode: next.mode,
        planEnabled: next.planEnabled ?? false,
        fastMode: next.fastMode ?? false,
        serviceTierSelection: next.serviceTierSelection,
        modelSelection: selection,
        provider: selection?.providerId ?? "",
        model: selection?.modelId ?? "",
        thought: selection?.options?.reasoningLevel ?? "",
      };
      setStoredState(nextState);
      if (!transientDraft) {
        persistV4ComposerDraft(workspacePath, workspaceIdentity, scopeId, next);
        lastPersistedDraftRef.current = next;
      }
    },
    [scopeKey, workspacePath, workspaceIdentity, scopeId, transientDraft],
  );
  const updateDraftConfig = useCallback(
    (update: (current: Partial<SessionConfigState>) => Partial<SessionConfigState>) => {
      const next = update(draftConfigRef.current);
      const mode = submissionModeSchema.safeParse(next.mode);
      updateComposerDraft((current) => ({
        ...current,
        mode: mode.success ? mode.data : current.mode,
        modelSelection: next.modelSelection,
        // The user has explicitly changed the selection; delayed default initialization from import must not overwrite it.
        ...(current.initializeFromNewTask
          ? { mode: mode.success ? mode.data : "build", initializeFromNewTask: undefined }
          : {}),
      }));
    },
    [updateComposerDraft],
  );
  const captureAcceptedModelSelection = useCallback(
    (selection: ModelSelection, expectedSelection: ModelSelection = selection): (() => void) => {
      const original = stateRef.current.draft.modelSelection;
      const effective = draftConfigRef.current.modelSelection;
      // The object key order is not a choice of identity; the protocol cannot be lost when the same option is rebuilt accepted Write back .
      if (
        effective?.providerId !== expectedSelection.providerId ||
        effective.modelId !== expectedSelection.modelId ||
        effective.options?.reasoningLevel !== expectedSelection.options?.reasoningLevel
      )
        return () => {};
      return () => {
        // Automatic matching is fixed only after this submission is received; old ACK No new intentions or new intentions are covered scope.
        if (
          stateRef.current.scopeKey !== scopeKey ||
          stateRef.current.draft.modelSelection !== original
        )
          return;
        updateComposerDraft((current) => ({ ...current, modelSelection: selection }));
      };
    },
    [scopeKey, updateComposerDraft],
  );
  const resolveInitialDraftConfig = useCallback((): Partial<SessionConfigState> | undefined => {
    if (!draftConfigRef.current.mode) return undefined;
    const config = { ...draftConfigRef.current };
    if (appFollowupMode) {
      config.followupMode = appFollowupMode;
    }
    return config;
  }, [appFollowupMode]);

  const updateComposerContent = useCallback(
    (content: Pick<V4ComposerDraft, "text" | "editorStateJson" | "mention">) => {
      updateComposerDraft((current) => ({
        ...current,
        editorStateJson: undefined,
        mention: undefined,
        ...content,
      }));
    },
    [updateComposerDraft],
  );
  const replaceComposerDraft = useCallback(
    (replacement: Omit<V4ComposerDraft, "updatedAt">) => {
      // Returning Editor Replacement/Configuration, but not to forget the license that has already been consumed, otherwise the old quick picture will again cover new options.
      updateComposerDraft((current) => ({
        ...replacement,
        lastPermissionGrantId: current.lastPermissionGrantId,
        updatedAt: Date.now(),
      }));
    },
    [updateComposerDraft],
  );

  const promoteComposerDraft = useCallback(
    (createdSessionId: string) => {
      if (stateRef.current.scopeKey !== scopeKey || sessionId !== null) return;
      const targetSessionId = createdSessionId.trim();
      if (!targetSessionId) return;
      // The first success was removed Root scope, actual Session no Composer Draft,
      // After repairing again Snapshot First write the goal, then remove the source, keep the full original text/Models/The choice.
      const written = persistV4ComposerDraft(
        workspacePath,
        workspaceIdentity,
        targetSessionId,
        stateRef.current.draft,
      );
      if (!written) return;
      if (!transientDraft) clearV4ComposerDraft(workspacePath, workspaceIdentity, scopeId);
    },
    [scopeId, scopeKey, sessionId, transientDraft, workspaceIdentity, workspacePath],
  );

  // ── workspace The directory of water mixing (see the document head description)──
  // The catalogue is ready (reload/Broadcasting/The last time the water was written) then jumped; otherwise read the least workspace presentation.
  useEffect(() => {
    const isDraft = sessionId === null;
    const store = useOrvletSessionStore.getState();
    const workspaceState = store.getWorkspaceState(workspacePath, workspaceIdentity);
    if (!agentStartupAllowed) {
      // V4 The directory is directly entering when no model RPC, Although Host Not to start CLI,
      // renderer It will continue to record normal waiting hydration error. readiness not passed idle;
      // registry After preparation, the dependent change will automatically return to the base effect.
      store.setConfigOptionsStatus(workspacePath, "idle", workspaceIdentity);
      return;
    }
    const configOptions = workspaceState.configOptions ?? [];
    const hasModePresentation = configOptions.some(
      (option) => option.category === "mode" && option.type === "select",
    );
    const hasSlashCommandCatalog = workspaceState.slashCommands.length > 0;
    const shouldHydrateCatalog = shouldHydrateWorkspaceCatalog({
      configOptions,
      sessionId,
      slashCommands: workspaceState.slashCommands,
    });
    logger.debug("[v4-workspace-catalog] hydration check", {
      catalogScope: isDraft ? "draft" : "known-session",
      hasModePresentation,
      hasSlashCommandCatalog,
      flightInProgress: workspaceCatalogHydrationFlights.has(workspaceKey),
      configOptionsStatus: workspaceState.configOptionsStatus,
      workspaceKey,
    });
    const existingFlight = workspaceCatalogHydrationFlights.get(workspaceKey);
    if (existingFlight) {
      return;
    }
    if (!shouldHydrateCatalog) {
      return;
    }

    store.setConfigOptionsStatus(workspacePath, "loading", workspaceIdentity);
    const flight = prepareWorkspaceWithOrvletSessionService({
      workspacePath,
      workspaceIdentity,
      provider: displayProvider,
      orvletSessionService,
    })
      .then((prepareResult) => {
        const baseOptions = prepareResult.configOptions ?? [];
        logger.debug("[v4-workspace-catalog] hydration done", {
          catalogScope: isDraft ? "draft" : "known-session",
          optionCount: baseOptions.length,
          slashCommandCount: prepareResult.slashCommands?.length ?? 0,
          modeCurrentValue: String(
            baseOptions.find((option) => option.category === "mode" && option.type === "select")
              ?.currentValue ?? "",
          ),
          workspaceKey,
        });
        const latest = useOrvletSessionStore.getState();
        latest.setConfigOptions(workspacePath, baseOptions, workspaceIdentity);
        latest.setConfigOptionsStatus(workspacePath, "ready", workspaceIdentity);
        latest.setSlashCommands(
          workspacePath,
          prepareResult.slashCommands ?? [],
          workspaceIdentity,
        );
      })
      .catch((error) => {
        useOrvletSessionStore
          .getState()
          .setConfigOptionsStatus(workspacePath, "error", workspaceIdentity);
        logger.warn(`[v4-workspace-catalog] workspace The Water List Failed: ${String(error)}`);
      })
      .finally(() => {
        workspaceCatalogHydrationFlights.delete(workspaceKey);
      });
    workspaceCatalogHydrationFlights.set(workspaceKey, flight);
  }, [
    agentStartupAllowed,
    displayProvider,
    sessionId,
    workspaceIdentity,
    workspaceKey,
    workspacePath,
    orvletSessionService,
  ]);

  const handleDraftSelectModel = useCallback(
    (modelProvider: string, model: string) => {
      const modelId = modelProvider ? `${modelProvider}/${model}` : model;
      const parsedSelection = parseModelPickerValue(modelId);
      // The user clicks on the model only determine the model identity; Reasoning No default values, stay empty and wait for the user to choose.
      const modelSelection = modelSelectionView
        ? (completeNewModelSelection(modelSelectionView, parsedSelection) ?? parsedSelection)
        : parsedSelection;
      logger.debug("[v4-draft-config] select model", {
        modelProvider,
        model,
        modelId,
        modelSelectionProviderId: modelSelection.providerId,
        modelSelectionModelId: modelSelection.modelId,
        workspacePath,
        workspaceIdentity: workspaceIdentity ?? null,
      });
      updateDraftConfig((current) => applyDraftModelSelection(current, modelSelection));
    },
    [modelSelectionView, updateDraftConfig, workspaceIdentity, workspacePath],
  );

  const handleDraftSelectThought = useCallback(
    (thought: string) => {
      updateDraftConfig((current) => {
        const providerId = current.modelSelection?.providerId ?? current.provider?.trim();
        const modelId = current.modelSelection?.modelId ?? current.model?.trim();
        if (!providerId || !modelId) return { ...current, thought };
        const reasoningLevel = thought.trim();
        return {
          ...current,
          modelSelection: {
            providerId,
            modelId,
            ...(reasoningLevel
              ? {
                  options: {
                    ...current.modelSelection?.options,
                    reasoningLevel,
                  },
                }
              : {}),
          },
          thought,
        };
      });
    },
    [updateDraftConfig],
  );

  const handleDraftSwitchMode = useCallback(
    (mode: string) => {
      if (mode === "plan" || mode === "plan-off") {
        updateComposerDraft((current) => ({
          ...current,
          mode: current.mode === "plan" ? "build" : (current.mode ?? "build"),
          planEnabled: mode === "plan",
          initializeFromNewTask: undefined,
        }));
        return;
      }
      // Models and models are present scope; No longer write the overall preference, and avoid other tasks reverse coverage.
      const parsed = submissionModeSchema.safeParse(mode);
      if (parsed.success)
        updateComposerDraft((current) => ({
          ...current,
          mode: parsed.data,
          initializeFromNewTask: undefined,
        }));
    },
    [updateComposerDraft],
  );

  const handleDraftSetFastMode = useCallback(
    (enabled: boolean) => {
      updateComposerDraft((current) => ({ ...current, fastMode: enabled }));
    },
    [updateComposerDraft],
  );

  const handleDraftSetTaskServiceTier = useCallback(
    (selection: TaskServiceTierSelection) => {
      updateComposerDraft((current) => ({
        ...current,
        fastMode: selection === "priority",
        serviceTierSelection: selection,
      }));
    },
    [updateComposerDraft],
  );

  return {
    modelSelectionRead,
    draftConfig,
    draftConfigRef,
    resolveInitialDraftConfig,
    composerDraft: draft,
    updateComposerContent,
    replaceComposerDraft,
    promoteComposerDraft,
    captureAcceptedModelSelection,
    handleDraftSelectModel,
    handleDraftSelectThought,
    handleDraftSwitchMode,
    handleDraftSetFastMode,
    handleDraftSetTaskServiceTier,
  };
}

/** createSession payload The draft config Parts (without choice to return to the empty object, not carrying config The key). */
export function buildDraftCreateConfigPayload(
  draftConfig: Partial<SessionConfigState>,
  appFollowupMode?: SessionConfigState["followupMode"] | null,
): { config?: Partial<SessionConfigState> } {
  const config: Partial<SessionConfigState> = { ...draftConfig };
  if (appFollowupMode) {
    config.followupMode = appFollowupMode;
  }
  return Object.keys(config).length > 0 ? { config } : {};
}
