/* eslint-disable max-lines -- the onboarding dialog covers the welcome page, session migration, external import and the final execution state; splitting it would increase the complexity of passing state across steps */
import { AdaptiveSetupStep } from "@/onboarding/AdaptiveSetupStep.js";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useClaudeSessionMigration } from "@/hooks/useClaudeSessionMigration.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useSettingsSync } from "@/hooks/useSettingsSync.js";
import { WelcomeCard } from "@/onboarding/WelcomeCard.js";
import { FirstModelStep, returnFirstMessageToComposer, type FirstModelActivity } from "@/onboarding/FirstModelCard.js";
import { FirstModelCloseConfirm } from "@/onboarding/FirstModelCloseConfirm.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getPathLeaf } from "@/lib/path.js";
import { logger } from "@/logger.js";
import {
  getOnboardingStepMessageKey,
  OnboardingWizardSidebar,
  OnboardingWizardFooter,
  OnboardingWizardHeader,
  type OnboardingView,
  type OnboardingWizardStep,
} from "@/onboarding/OnboardingDialogParts.js";
import {
  OnboardingExternalAgentImportStep,
  OnboardingMigrationStep,
  OnboardingSessionsStep,
  OnboardingFinishStep,
  type OnboardingWorkspaceCandidate,
} from "@/onboarding/OnboardingFlowParts.js";
import { OnboardingRuntimeView } from "@/onboarding/OnboardingRuntimeView.js";
import type { OnboardingRuntimeId } from "@/onboarding/onboardingRuntime.js";
import { OnboardingAgentsFileStep } from "@/onboarding/OnboardingAgentsFileStep.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import {
  shouldAutoScanOnboardingSessions,
  useOnboardingMigration,
} from "@/onboarding/useOnboardingMigration.js";
import { useOnboardingAgentsFileMigration } from "@/onboarding/useOnboardingAgentsFileMigration.js";
import { useServices } from "@/hooks/useServices.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { useExternalAgentImportCategoryState } from "@/settings/ExternalAgentImportDialog.js";
import { WelcomeWizard, type WelcomeWizardPort } from "@/onboarding/WelcomeWizard.js";
import { useWelcomeAgentReadiness } from "@/onboarding/useWelcomeAgentReadiness.js";

// The import wizard and its dependencies load only when this step is opened (specs/desktop-build-contract.md,
// renderer eager set), not with the first window.
const ConversationImportWizardSection = lazy(() =>
  import("@/settings/ConversationImportWizard.js").then((module) => ({
    default: module.ConversationImportWizardSection,
  })),
);

export { shouldAutoScanOnboardingSessions } from "@/onboarding/useOnboardingMigration.js";

const ONBOARDING_STEP_ORDER: OnboardingWizardStep[] = [
  "session",
  "conversations",
  "skills-import",
  "mcp-import",
  // The plug-in import steps are not enabled.
  // "plugins-import",
  "commands-import",
  "agents-file",

  "migration",
];

/** Views where a click outside the dialog is ignored instead of closing it. */
export function shouldIgnoreOutsideInteraction(view: OnboardingView): boolean {
  return view === "welcome";
}

export function OnboardingDialog(props: {
  workspacePath?: string;
  workspaceIdentity?: string;
  isDesktop?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const trainingAvailable = Boolean(platform?.trainAndExport);
  const confirmDialog = useConfirmDialog();
  const settingsSync = useSettingsSync({
    workspacePath: props.workspacePath,
    workspaceIdentity: props.workspaceIdentity,
  });
  // Row 2432: the setup profile is chosen on the Train tab's Install profile card, not here.
  const { settings } = useSettings();
  const offlineMode = settings?.offlineMode === true;
  const sessionMigration = useClaudeSessionMigration({
    workspacePath: props.workspacePath ?? null,
    isDesktop: props.isDesktop,
  });
  const onboardingDialogRequested = useOrvletStore((state) => state.onboardingDialogRequested);
  const clearOnboardingDialogRequest = useOrvletStore((state) => state.clearOnboardingDialogRequest);
  const setOnboardingDialogOpen = useOrvletStore((state) => state.setOnboardingDialogOpen);
  useEffect(() => {
    setOnboardingDialogOpen(settingsSync.state.open);
    return () => setOnboardingDialogOpen(false);
  }, [settingsSync.state.open, setOnboardingDialogOpen]);
  const [view, setView] = useState<OnboardingView>("welcome");
  const [runtimeInitialChoice, setRuntimeInitialChoice] = useState<OnboardingRuntimeId>("engine");
  const [runtimeBackView, setRuntimeBackView] = useState<"welcome" | "model">("welcome");
  const [wizardStep, setWizardStep] = useState<OnboardingWizardStep>("session");
  const [selectedWorkspacePaths, setSelectedWorkspacePaths] = useState<string[]>([]);
  // First-run rank 15: the Your Mac card reports a running download and any queued text here, so a
  // close asks first and the text goes back to the composer instead of being lost.
  const firstModelActivityRef = useRef<FirstModelActivity | null>(null);
  const [firstModelCloseConfirm, setFirstModelCloseConfirm] = useState(false);
  const initializedWorkspaceSelectionRef = useRef(false);
  const autoScannedSessionStepRef = useRef(false);

  // No scope selection for the guided stage; the target is the current-level workspace, injected directly into the service.
  const { settingsSyncService } = useServices();
  // Row 3197: the wizard must use the same Host as the terminal it opens. A remote workspace's
  // readiness, discovery and import therefore go through this workspace's own services, never
  // the local base Host; a remote connection that is not ready starts nothing.
  const welcomeWorkspace = useWorkspaceServicesResolution(
    props.workspacePath ?? null,
    undefined,
    props.workspaceIdentity,
  );
  const welcomeTaskService = welcomeWorkspace.services.orvletTaskService;
  const welcomeUnavailableReason =
    welcomeWorkspace.connectionKind === "remote-waiting"
      ? intl.formatMessage({ id: "onboarding.welcomeWizard.remoteWaiting" })
      : null;
  // Row 3197: the welcome wizard's readiness check reads the same terminal-agent catalog as
  // Settings → Coding agents → Run in a terminal; it checks the exact command the terminal
  // would use. No credentials are read and no command runs from this check.
  const welcomeAgentReadiness = useWelcomeAgentReadiness(
    view === "welcome-wizard" && !welcomeUnavailableReason,
    welcomeWorkspace.services,
  );
  const welcomeWizardPort: WelcomeWizardPort = {
    agentItems: welcomeAgentReadiness.items,
    agentLoading: welcomeAgentReadiness.loading,
    agentError: welcomeAgentReadiness.error,
    onRefreshAgents: welcomeAgentReadiness.refresh,
    discoverProjects:
      !welcomeUnavailableReason && welcomeTaskService.discoverWelcomeProjects
        ? () => welcomeTaskService.discoverWelcomeProjects!()
        : null,
    importProjects:
      !welcomeUnavailableReason && welcomeTaskService.importWelcomeProjects
        ? (workspacePaths, importId) =>
            welcomeTaskService.importWelcomeProjects!({ workspacePaths, importId })
        : null,
    cancelImport: welcomeUnavailableReason
      ? null
      : welcomeTaskService.cancelWelcomeProjectImport
        ? (importId) => welcomeTaskService.cancelWelcomeProjectImport!({ importId })
        : null,
  };

  const skillsImportState = useExternalAgentImportCategoryState({
    category: "skills",
    enabled: view === "wizard" && wizardStep === "skills-import",
    settingsSyncService,
    workspacePath: props.workspacePath,
    workspaceIdentity: props.workspaceIdentity,
  });
  const mcpImportState = useExternalAgentImportCategoryState({
    category: "mcpServers",
    enabled: view === "wizard" && wizardStep === "mcp-import",
    settingsSyncService,
    workspacePath: props.workspacePath,
    workspaceIdentity: props.workspaceIdentity,
  });
  /*
   * The plug-in import steps are not enabled.
   * const pluginsImportState = useExternalAgentImportCategoryState({
   *   category: "plugins",
   *   enabled: view === "wizard" && wizardStep === "plugins-import",
   *   settingsSyncService,
   *   workspacePath: props.workspacePath,
   *   workspaceIdentity: props.workspaceIdentity,
   * });
   */
  const commandsImportState = useExternalAgentImportCategoryState({
    category: "commands",
    enabled: view === "wizard" && wizardStep === "commands-import",
    settingsSyncService,
    workspacePath: props.workspacePath,
    workspaceIdentity: props.workspaceIdentity,
  });
  const agentsFileMigration = useOnboardingAgentsFileMigration({
    enabled: view === "wizard" && wizardStep === "agents-file",
    workspacePath: props.workspacePath,
    workspaceIdentity: props.workspaceIdentity,
  });

  const workspaceCandidates = useMemo<OnboardingWorkspaceCandidate[]>(() => {
    const byWorkspace = new Map<string, OnboardingWorkspaceCandidate>();

    for (const candidate of sessionMigration.candidates) {
      const current = byWorkspace.get(candidate.workspacePath);
      if (current) {
        current.sessionCount += 1;
        continue;
      }

      byWorkspace.set(candidate.workspacePath, {
        workspacePath: candidate.workspacePath,
        label: getPathLeaf(candidate.workspacePath),
        sessionCount: 1,
      });
    }

    return [...byWorkspace.values()].sort((left, right) => right.sessionCount - left.sessionCount);
  }, [sessionMigration.candidates]);

  const externalImportSelections = useMemo(
    () => [
      ...skillsImportState.selections,
      ...mcpImportState.selections,
      ...commandsImportState.selections,
    ],
    [commandsImportState.selections, mcpImportState.selections, skillsImportState.selections],
  );
  const totalExternalImportSelectedCount =
    skillsImportState.selectedCount +
    mcpImportState.selectedCount +
    commandsImportState.selectedCount;
  const { finishExecution, resetFinishExecution } = useOnboardingMigration(
    view,
    wizardStep,
    selectedWorkspacePaths,
    externalImportSelections,
    sessionMigration,
    agentsFileMigration,
    settingsSync,
    // The agent setup steps are not enabled and are not imported into its default options.
    { includeSettingsSelections: false },
  );

  useEffect(() => {
    if (!settingsSync.state.open) {
      setView("welcome");
      setRuntimeInitialChoice("engine");
      setRuntimeBackView("welcome");
      setWizardStep("session");
      setSelectedWorkspacePaths([]);
      // A close question left open when the dialog closed another way (for example the card closing
      // itself after a queued message ran) must not come back over a card with no download.
      setFirstModelCloseConfirm(false);
      resetFinishExecution();
      initializedWorkspaceSelectionRef.current = false;
      autoScannedSessionStepRef.current = false;
      return;
    }
  }, [settingsSync.state.open, resetFinishExecution]);

  useEffect(() => {
    if (!onboardingDialogRequested) {
      return;
    }

    if (onboardingDialogRequested === "runtime") {
      setRuntimeInitialChoice("engine");
      setRuntimeBackView("welcome");
    }
    setView(
      onboardingDialogRequested === "migration"
        ? "wizard"
        : onboardingDialogRequested === "runtime"
          ? "runtime"
          : onboardingDialogRequested === "welcome-wizard"
            ? "welcome-wizard"
            : onboardingDialogRequested === "model"
              ? "model"
              : "welcome",
    );
    setWizardStep("session");
    resetFinishExecution();
    settingsSync.actions.reopen();
    clearOnboardingDialogRequest();
  }, [
    clearOnboardingDialogRequest,
    onboardingDialogRequested,
    resetFinishExecution,
    settingsSync.actions,
  ]);

  useEffect(() => {
    if (view !== "wizard" || wizardStep !== "session") {
      autoScannedSessionStepRef.current = false;
    }
  }, [view, wizardStep]);

  useEffect(() => {
    if (
      !shouldAutoScanOnboardingSessions({
        view,
        wizardStep,
        supported: sessionMigration.supportState.supported,
        isScanning: sessionMigration.isScanning,
        candidateCount: sessionMigration.candidates.length,
        scanError: sessionMigration.scanError,
        hasAutoScannedInCurrentEntry: autoScannedSessionStepRef.current,
      })
    ) {
      return;
    }

    autoScannedSessionStepRef.current = true;
    void sessionMigration.scan();
  }, [
    sessionMigration.candidates.length,
    sessionMigration.isScanning,
    sessionMigration.scan,
    sessionMigration.scanError,
    sessionMigration.supportState.supported,
    view,
    wizardStep,
  ]);

  useEffect(() => {
    setSelectedWorkspacePaths((previous) => {
      const nextWorkspacePaths = [
        ...new Set(sessionMigration.candidates.map((candidate) => candidate.workspacePath)),
      ];

      if (nextWorkspacePaths.length === 0) {
        initializedWorkspaceSelectionRef.current = false;
        return [];
      }

      if (!initializedWorkspaceSelectionRef.current) {
        initializedWorkspaceSelectionRef.current = true;
        return nextWorkspacePaths;
      }

      return previous.filter((workspacePath) => nextWorkspacePaths.includes(workspacePath));
    });
  }, [sessionMigration.candidates]);

  const selectedWorkspaceCount = selectedWorkspacePaths.length;
  /** When there is no session, or external import items are disallowed, entry to the migration step is disabled. */
  const beginMigrationDisabled =
    selectedWorkspaceCount === 0 &&
    totalExternalImportSelectedCount === 0 &&
    !agentsFileMigration.selected;
  const settingsCompletedTaskCount = useMemo(
    () =>
      settingsSync.state.tasks.filter(
        (task) => task.status !== "pending" && task.status !== "running",
      ).length,
    [settingsSync.state.tasks],
  );
  const totalExecutionTaskCount =
    finishExecution.sessionTotalCount +
    finishExecution.agentsFileTotalCount +
    externalImportSelections.length;
  const completedExecutionTaskCount =
    finishExecution.sessionCompletedCount +
    finishExecution.agentsFileCompletedCount +
    settingsCompletedTaskCount;
  const overallProgress =
    totalExecutionTaskCount > 0
      ? Math.round((completedExecutionTaskCount / totalExecutionTaskCount) * 100)
      : finishExecution.finished
        ? 100
        : 0;

  const stepMessageKey = getOnboardingStepMessageKey(wizardStep);
  const dialogTitle =
    view === "welcome" || view === "model" || view === "runtime" || view === "welcome-wizard"
      ? intl.formatMessage({ id: "onboarding.dialog.title" })
      : intl.formatMessage({ id: `onboarding.step.${stepMessageKey}` });
  const dialogDescription =
    view === "welcome" || view === "model" || view === "runtime" || view === "welcome-wizard"
      ? intl.formatMessage({ id: "onboarding.dialog.description" })
      : wizardStep === "agents-file"
        ? ""
        : intl.formatMessage({ id: `onboarding.stepDescription.${stepMessageKey}` });

  const toggleWorkspaceSelection = (workspacePath: string) => {
    setSelectedWorkspacePaths((previous) =>
      previous.includes(workspacePath)
        ? previous.filter((current) => current !== workspacePath)
        : [...previous, workspacePath],
    );
  };

  const clearWorkspaceSelection = () => {
    setSelectedWorkspacePaths([]);
  };

  const selectAllWorkspaces = () => {
    setSelectedWorkspacePaths(workspaceCandidates.map((workspace) => workspace.workspacePath));
  };

  const goToPreviousWizardStep = useCallback(() => {
    const currentIndex = ONBOARDING_STEP_ORDER.indexOf(wizardStep);
    if (currentIndex <= 0) {
      setView("welcome");
      return;
    }
    setWizardStep(ONBOARDING_STEP_ORDER[currentIndex - 1] ?? "session");
  }, [wizardStep]);

  const goToNextWizardStep = useCallback(() => {
    const currentIndex = ONBOARDING_STEP_ORDER.indexOf(wizardStep);
    const nextStep = ONBOARDING_STEP_ORDER[currentIndex + 1];
    if (nextStep && nextStep !== "migration") {
      setWizardStep(nextStep);
    }
  }, [wizardStep]);

  const handleBeginMigration = useCallback(async () => {
    if (agentsFileMigration.selected) {
      const confirmed = await confirmDialog({
        title: intl.formatMessage({ id: "onboarding.agentsFile.confirmTitle" }),
        description: intl.formatMessage(
          { id: "onboarding.agentsFile.confirmDescription" },
          {
            source: agentsFileMigration.status?.sourcePath ?? "~/.claude/CLAUDE.md",
            target: agentsFileMigration.status?.targetPath ?? "~/.orvlet/AGENTS.md",
          },
        ),
        confirmLabel: intl.formatMessage({ id: "onboarding.agentsFile.confirmAction" }),
        cancelLabel: intl.formatMessage({ id: "common.cancel" }),
      });

      if (!confirmed) {
        logger.info("[OnboardingDialog] AGENTS.md migration canceled by user", {
          workspacePath: props.workspacePath ?? null,
          workspaceIdentity: props.workspaceIdentity ?? null,
        });
        return;
      }
    }

    setWizardStep("migration");
  }, [
    agentsFileMigration.selected,
    agentsFileMigration.status?.sourcePath,
    agentsFileMigration.status?.targetPath,
    confirmDialog,
    intl,
    props.workspaceIdentity,
    props.workspacePath,
  ]);

  /** Closes the dialog; queued or unsent first-model text goes back to the composer draft. */
  const closeOnboarding = useCallback(
    (pendingText: string | null | undefined = firstModelActivityRef.current?.pendingText) => {
      returnFirstMessageToComposer(pendingText, props.workspacePath, props.workspaceIdentity);
      setFirstModelCloseConfirm(false);
      settingsSync.actions.close();
    },
    [props.workspaceIdentity, props.workspacePath, settingsSync.actions],
  );

  const cancelFirstModelDownloadAndClose = useCallback(async () => {
    const activity = firstModelActivityRef.current;
    // Read the text before cancelling: the card hands it back to its own draft on the next render.
    const pendingText = activity?.pendingText ?? null;
    try {
      await activity?.cancelDownload();
    } finally {
      closeOnboarding(pendingText);
    }
  }, [closeOnboarding]);

  const handleCloseRequest = useCallback(async () => {
    if (!finishExecution.running) {
      if ((view === "model" || view === "runtime") && firstModelActivityRef.current?.downloadActive) {
        // A second close request (Escape) while the question shows means "stay".
        setFirstModelCloseConfirm((showing) => !showing);
        return;
      }
      closeOnboarding();
      return;
    }

    logger.info("[OnboardingDialog] migration close requested while running", {
      workspacePath: props.workspacePath ?? null,
      workspaceIdentity: props.workspaceIdentity ?? null,
      currentTaskLabel: finishExecution.currentTaskLabel,
      overallProgress,
    });

    const confirmed = await confirmDialog({
      title: intl.formatMessage({ id: "onboarding.migration.confirmCloseTitle" }),
      description: intl.formatMessage({
        id: "onboarding.migration.confirmCloseDescription",
      }),
      confirmLabel: intl.formatMessage({ id: "onboarding.migration.confirmCloseConfirm" }),
      cancelLabel: intl.formatMessage({ id: "common.cancel" }),
    });

    if (!confirmed) {
      logger.info("[OnboardingDialog] migration close canceled by user", {
        workspacePath: props.workspacePath ?? null,
        workspaceIdentity: props.workspaceIdentity ?? null,
      });
      return;
    }

    settingsSync.actions.close();
  }, [
    closeOnboarding,
    confirmDialog,
    finishExecution.currentTaskLabel,
    finishExecution.running,
    intl,
    overallProgress,
    props.workspaceIdentity,
    props.workspacePath,
    settingsSync.actions,
    view,
  ]);

  const renderWizardBody = () => {
    switch (wizardStep) {
      case "session":
        return (
          <OnboardingSessionsStep
            migration={sessionMigration}
            workspaceCandidates={workspaceCandidates}
            selectedWorkspacePaths={selectedWorkspacePaths}
            onToggleWorkspace={toggleWorkspaceSelection}
            onSelectAll={selectAllWorkspaces}
            onClearSelection={clearWorkspaceSelection}
          />
        );
      case "conversations":
        // Row 1623 entry point: the same staged, per-file-previewed wizard as Settings →
        // Migration, opened on Codex (the Sessions step already covers Claude Code by workspace).
        return (
          <div className="h-full min-h-0 overflow-y-auto" data-testid="onboarding-conversation-import">
            <Suspense fallback={null}>
              <ConversationImportWizardSection
                workspacePath={props.workspacePath ?? null}
                {...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {})}
                defaultSource="codex"
              />
            </Suspense>
          </div>
        );
      case "skills-import":
        return (
          <OnboardingExternalAgentImportStep
            category="skills"
            state={skillsImportState}
            workspacePath={props.workspacePath}
          />
        );
      case "mcp-import":
        return (
          <OnboardingExternalAgentImportStep
            category="mcpServers"
            state={mcpImportState}
            workspacePath={props.workspacePath}
          />
        );
      /*
       * The plug-in import steps are not enabled.
       * case "plugins-import":
       *   return (
       *     <OnboardingExternalAgentImportStep
       *       category="plugins"
       *       state={pluginsImportState}
       *       workspacePath={props.workspacePath}
       *     />
       *   );
       */
      case "commands-import":
        return (
          <OnboardingExternalAgentImportStep
            category="commands"
            state={commandsImportState}
            workspacePath={props.workspacePath}
          />
        );
      case "agents-file":
        return <OnboardingAgentsFileStep migration={agentsFileMigration} />;

      case "migration":
        return finishExecution.finished ? (
          <OnboardingFinishStep
            overallProgress={overallProgress}
            finishExecution={finishExecution}
            settingsImportedCount={settingsSync.state.result?.successCount ?? 0}
            settingsSkippedCount={settingsSync.state.result?.skippedCount ?? 0}
            settingsFailedCount={settingsSync.state.result?.failedCount ?? 0}
          />
        ) : (
          <OnboardingMigrationStep
            overallProgress={overallProgress}
            finishExecution={finishExecution}
          />
        );
    }
  };

  return (
    <Dialog
      open={settingsSync.state.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          // onboarding In the migration execution, even if the top right corner is hidden, the closing button, Radix It will still respond to the mask click and Esc.
          // Before here directly close The long-term migration task will be instantly turned off, and the user will not get a second confirmation; the unified receiver will not be mistaken until the logic is confirmed.
          void handleCloseRequest();
        }
      }}
    >
      <DialogContent
        className={
          (view === "welcome" || view === "model" || view === "tailored")
            ? "max-w-md overflow-hidden rounded-2xl p-0"
            : "h-[calc(100vh-6rem)] max-w-4xl max-h-168 overflow-hidden rounded-2xl p-0"
        }
        showCloseButton
        onInteractOutside={(event) => {
          // A stray click outside must not end first run while the welcome card is showing;
          // Escape and the close button still close (specs/onboarding.md, "Once").
          if (shouldIgnoreOutsideInteraction(view)) event.preventDefault();
        }}
      >
        <DialogTitle className="sr-only">{dialogTitle}</DialogTitle>
        <DialogDescription className="sr-only">{dialogDescription}</DialogDescription>
        {(view === "model" || view === "runtime") && firstModelCloseConfirm ? (
          <FirstModelCloseConfirm
            hasQueuedText={Boolean(firstModelActivityRef.current?.pendingText)}
            onKeepDownloading={() => closeOnboarding()}
            onCancelDownload={() => void cancelFirstModelDownloadAndClose()}
            onStay={() => setFirstModelCloseConfirm(false)}
          />
        ) : null}

        {view === "tailored" ? (
          <AdaptiveSetupStep
            workspacePath={props.workspacePath}
            workspaceIdentity={props.workspaceIdentity}
            onBack={() => setView("welcome")}
            onSaved={() => setView("model")}
          />
        ) : view === "runtime" ? (
          <OnboardingRuntimeView
            key={`${runtimeInitialChoice}:${runtimeBackView}`}
            initialRuntime={runtimeInitialChoice}
            onBack={() => setView(runtimeBackView)}
            onDone={settingsSync.actions.close}
            workspacePath={props.workspacePath}
            workspaceIdentity={props.workspaceIdentity}
            localHost={welcomeWorkspace.connectionKind === "local-ready"}
            offline={offlineMode}
            activityRef={firstModelActivityRef}
          />
        ) : view === "model" ? (
          <FirstModelStep
            onDone={settingsSync.actions.close}
            onCloud={() => {
              setRuntimeInitialChoice("other");
              setRuntimeBackView("model");
              setView("runtime");
            }}
            workspacePath={props.workspacePath}
            workspaceIdentity={props.workspaceIdentity}
            localHost={welcomeWorkspace.connectionKind === "local-ready"}
            offline={offlineMode}
            activityRef={firstModelActivityRef}
          />
        ) : view === "welcome-wizard" ? (
          <WelcomeWizard
            port={welcomeWizardPort}
            workspacePath={props.workspacePath ?? null}
            unavailableReason={welcomeUnavailableReason}
            onClose={settingsSync.actions.close}
          />
        ) : view === "welcome" ? (
          <WelcomeCard
            onContinue={() => setView("model")}
            trainingAvailable={trainingAvailable}
            onImport={() => {
              setView("wizard");
              setWizardStep("session");
            }}
            onApiKey={() => {
              setRuntimeInitialChoice("other");
              setRuntimeBackView("welcome");
              setView("runtime");
            }}
            onTailor={() => setView("tailored")}
            onSetupAgents={() => setView("welcome-wizard")}
          />
        ) : (
          <div className="flex h-full min-h-0 min-w-0">
            <OnboardingWizardSidebar currentStep={wizardStep} />
            <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-hidden p-6">
              <OnboardingWizardHeader title={dialogTitle} description={dialogDescription} />
              <div className="min-h-0 flex-1">{renderWizardBody()}</div>
              <OnboardingWizardFooter
                currentStep={wizardStep}
                selectedWorkspaceCount={selectedWorkspaceCount}
                finishRunning={finishExecution.running}
                finishReady={finishExecution.finished}
                onBackToWelcome={() => setView("welcome")}
                onBackStep={goToPreviousWizardStep}
                onNextStep={goToNextWizardStep}
                onBeginMigration={() => void handleBeginMigration()}
                onFinish={settingsSync.actions.finish}
                beginMigrationDisabled={beginMigrationDisabled}
              />
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
