// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Draft configuration, readiness gate, temporary/profile revisions, model
// selection view, submission factory, and draft-to-session promotion for
// SessionPane (row 3494).

import { useCallback, useEffect, useRef, useState } from "react";
import type { OrvletProvider, SessionCreateSource } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { useServices } from "@/hooks/useServices.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { tagPromptsAwaitingTask } from "@/lib/promptHistoryStorage.js";
import { logger } from "@/logger.js";
import { useDraftAgentProfileStore } from "@/store/draftAgentProfileStore.js";
import { useDraftExternalAgentStore } from "@/store/draftExternalAgentStore.js";
import { useDraftPermissionProfileStore } from "@/store/draftPermissionProfileStore.js";
import { useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import type { GroupedDraftTaskState } from "@/store/orvletSessionStoreTypes.js";
import { isTemporaryDraft, useTemporaryChatStore } from "@/store/temporaryChatStore.js";
import { projectSessionConfigToTaskConfigOptions } from "@/v4/composer/sessionConfigTaskCache.js";
import { useDraftConfigControl } from "@/v4/composer/useDraftConfigControl.js";
import { useDraftModelReadinessGate } from "@/v4/composer/useDraftModelReadinessGate.js";
import { V4_PRIMARY_PANE_ID } from "@/v4/paneLayoutTree.js";
import {
  promotePrimaryDraftSidePanes,
  resetPrimaryDraftWorkspaceChoices,
} from "@/v4/promotePrimaryDraftSidePanes.js";
import { useDraftLinkModel } from "../useDraftLinkModel.js";
import { resolveDraftExternalAgentChosen } from "../draftExternalAgentChosen.js";
import { resolveModelSelectionView } from "../modelSelectionView.js";
import { resolveSessionAiChoosesOwnModel } from "../sessionAiChoosesOwnModel.js";
import { useSessionPaneComposerSubmissionReady } from "../useSessionPaneComposerSubmissionReady.js";
import { useSessionPaneCreateSubmissionFromComposer } from "../useSessionPaneCreateSubmissionFromComposer.js";
import { useSessionPaneExternalTextInsert } from "../useSessionPaneExternalTextInsert.js";
import { useSessionPaneSessionAi } from "../useSessionPaneSessionAi.js";

type ServicesShape = ReturnType<typeof useServices>;

export interface SessionPaneDraftControllerInput {
  paneId: string;
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  workspaceKey: string;
  provider: OrvletProvider | undefined;
  snapshot: ConversationSnapshot | null;
  modelSelectionService: ServicesShape["modelSelectionService"];
  intl: IntlInstance;
  onSessionCreated: ((sessionId: string) => void) | undefined;
}

export function useSessionPaneDraftController({
  paneId,
  sessionId,
  workspacePath,
  workspaceIdentity,
  workspaceKey,
  provider,
  snapshot,
  modelSelectionService,
  intl,
  onSessionCreated,
}: SessionPaneDraftControllerInput) {
  const workspaceConfigOptions = useOrvletSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).configOptions,
  );
  useEffect(() => {
    if (
      !sessionId ||
      snapshot?.sessionId !== sessionId ||
      !snapshot.config.provider.trim() ||
      !snapshot.config.model.trim() ||
      !workspaceConfigOptions?.length
    ) {
      return;
    }
    useOrvletSessionStore
      .getState()
      .setTaskConfigOptions(
        workspacePath,
        sessionId,
        projectSessionConfigToTaskConfigOptions(workspaceConfigOptions, snapshot.config),
        workspaceIdentity,
      );
  }, [
    sessionId,
    snapshot?.config.mode,
    snapshot?.config.model,
    snapshot?.config.provider,
    snapshot?.config.thought,
    snapshot?.sessionId,
    workspaceConfigOptions,
    workspaceIdentity,
    workspacePath,
  ]);

  const composerTextInsertRequest = useOrvletSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).composerTextInsertRequest,
  );
  const draftAgentProfileRevision = useDraftAgentProfileStore(
    (state) => (state.revisionByWorkspaceKey[workspaceKey] ?? 0) + state.defaultRevision,
  );
  const draftPermissionProfileRevision = useDraftPermissionProfileStore(
    (state) => state.revisionByWorkspaceKey[workspaceKey] ?? 0,
  );
  const draftExternalAgentChoice = useDraftExternalAgentStore(
    (state) => state.byWorkspaceKey[workspaceKey],
  );
  const { draftExternalAgentChosen } = resolveDraftExternalAgentChosen({
    draftExternalAgentChoice,
  });
  const draftRuntimeInvalidationVersion = useOrvletSessionStore(
    (store) =>
      store.getWorkspaceState(workspacePath, workspaceIdentity).draftRuntimeInvalidationVersion,
  );
  const draftFocusVersion = useOrvletSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).draftFocusVersion,
  );
  const temporaryDraft = useTemporaryChatStore(
    (state) =>
      sessionId === null &&
      isTemporaryDraft(state.draftVersionByWorkspaceKey, workspaceKey, draftFocusVersion),
  );
  const temporarySession = useTemporaryChatStore((state) =>
    sessionId ? Boolean(state.sessions[sessionId]) : false,
  );
  const temporaryDraftRef = useRef(temporaryDraft);
  temporaryDraftRef.current = temporaryDraft;

  const { handleExternalTextInsertApplied } = useSessionPaneExternalTextInsert({
    workspacePath,
    workspaceIdentity,
  });

  const {
    agentStartupAllowed: draftAgentStartupAllowed,
    error: draftModelReadinessError,
    dismissError: dismissDraftModelReadinessError,
    ensureReadyForSend: ensureDraftModelReadyForSend,
    markProviderNotReady: markDraftProviderNotReady,
  } = useDraftModelReadinessGate({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    modelSelectionService,
  });

  const {
    composerDraft,
    modelSelectionRead,
    draftConfig,
    draftConfigRef,
    resolveInitialDraftConfig,
    handleDraftSelectModel,
    handleDraftSelectThought,
    handleDraftSwitchMode,
    handleDraftSetFastMode,
    handleDraftSetTaskServiceTier,
    promoteComposerDraft,
    captureAcceptedModelSelection,
    replaceComposerDraft,
    updateComposerContent,
  } = useDraftConfigControl({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    localDraftScopeId: paneId === V4_PRIMARY_PANE_ID ? undefined : `pane:${paneId}`,
    sessionConfig: snapshot?.sessionId === sessionId ? snapshot.config : null,
    agentStartupAllowed: draftAgentStartupAllowed,
    modelSelectionService,
  });
  const { modelSelectionView } = resolveModelSelectionView({ modelSelectionRead });
  useDraftLinkModel({
    workspacePath,
    isDraft: sessionId === null,
    view: modelSelectionView,
    select: handleDraftSelectModel,
  });

  const draftModelSelectionRevisionRef = useRef<number | null>(null);
  useEffect(() => {
    if (sessionId !== null) {
      draftModelSelectionRevisionRef.current = null;
      return;
    }
    const revision = modelSelectionView?.revision ?? null;
    const previousRevision = draftModelSelectionRevisionRef.current;
    draftModelSelectionRevisionRef.current = revision;
    if (
      revision === null ||
      previousRevision === null ||
      revision === previousRevision ||
      (draftConfigRef.current.provider && draftConfigRef.current.model)
    ) {
      return;
    }
    useOrvletSessionStore.getState().invalidateDraftRuntime(workspacePath, workspaceIdentity);
  }, [draftConfigRef, modelSelectionView?.revision, sessionId, workspaceIdentity, workspacePath]);

  const { createSubmissionFromComposer } = useSessionPaneCreateSubmissionFromComposer({
    draftConfigRef,
    modelSelectionView,
    sessionId,
    draftExternalAgentChosen,
    snapshot,
  });
  const { sessionAi } = useSessionPaneSessionAi({
    snapshot,
    modelSelectionView,
  });
  const { sessionAiChoosesOwnModel } = resolveSessionAiChoosesOwnModel({ sessionAi });
  const { composerSubmissionReady } = useSessionPaneComposerSubmissionReady({
    sessionId,
    draftExternalAgentChosen,
    snapshot,
    sessionAiChoosesOwnModel,
    draftConfig,
    modelSelectionView,
  });

  const promoteGroupedDraftTask = useOrvletSessionStore((state) => state.promoteGroupedDraftTask);
  const backgroundSendRef = useRef(false);
  const [backgroundSendGeneration, setBackgroundSendGeneration] = useState(0);

  const handleDraftSessionCreated = useCallback(
    (
      createdSessionId: string,
      groupedDraftTask: GroupedDraftTaskState | null | undefined,
      _createSource?: SessionCreateSource,
      _messageId?: string,
    ) => {
      promoteComposerDraft(createdSessionId);
      tagPromptsAwaitingTask(workspacePath, createdSessionId);
      resetPrimaryDraftWorkspaceChoices(paneId, workspaceKey);
      if (groupedDraftTask) {
        promoteGroupedDraftTask(
          workspacePath,
          createdSessionId,
          groupedDraftTask,
          workspaceIdentity,
        );
        logger.debug("[v4-pane] grouped draft promoted", {
          createdSessionId,
          draftId: groupedDraftTask.draftId,
        });
      }
      if (backgroundSendRef.current) {
        backgroundSendRef.current = false;
        setBackgroundSendGeneration((value) => value + 1);
        toast(intl.formatMessage({ id: "taskQuickActions.backgroundStarted" }), {
          variant: "info",
          actionLabel: intl.formatMessage({ id: "taskQuickActions.open" }),
          onAction: () => onSessionCreated?.(createdSessionId),
          dismissible: true,
          durationMs: 8000,
        });
        return;
      }
      promotePrimaryDraftSidePanes(paneId, { workspaceKey, sessionId: createdSessionId });
      onSessionCreated?.(createdSessionId);
    },
    [
      intl,
      onSessionCreated,
      paneId,
      promoteComposerDraft,
      promoteGroupedDraftTask,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const prewarmInvalidationVersion =
    draftRuntimeInvalidationVersion +
    draftAgentProfileRevision +
    draftPermissionProfileRevision +
    backgroundSendGeneration;

  return {
    composerTextInsertRequest,
    draftExternalAgentChoice,
    draftExternalAgentChosen,
    temporaryDraft,
    temporarySession,
    temporaryDraftRef,
    handleExternalTextInsertApplied,
    draftAgentStartupAllowed,
    draftModelReadinessError,
    dismissDraftModelReadinessError,
    ensureDraftModelReadyForSend,
    markDraftProviderNotReady,
    composerDraft,
    modelSelectionRead,
    modelSelectionView,
    draftConfig,
    draftConfigRef,
    resolveInitialDraftConfig,
    handleDraftSelectModel,
    handleDraftSelectThought,
    handleDraftSwitchMode,
    handleDraftSetFastMode,
    handleDraftSetTaskServiceTier,
    captureAcceptedModelSelection,
    replaceComposerDraft,
    updateComposerContent,
    createSubmissionFromComposer,
    sessionAi,
    composerSubmissionReady,
    backgroundSendRef,
    handleDraftSessionCreated,
    prewarmInvalidationVersion,
  };
}
