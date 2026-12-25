/* eslint-disable max-lines -- The remote-connection flow state is temporarily centralized in a single component; a separate split is planned later. */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  createUuid,
  parseSshHostKeyError,
  type RemoteTarget,
  type RemoteWorkspaceSessionEntry,
  type SshHostKeyProblem,
  type WSLDistro,
} from "@orvlet/shared";
import {
  TID_SSH_CONNECT_TRIGGER,
  TID_SSH_DIALOG,
  TID_SSH_ERROR,
  TID_SSH_SUCCESS,
} from "@orvlet/shared";
import { AlertTriangleIcon } from "lucide-react";
import { Button, buttonVariants } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogHeader } from "@/components/ui/dialog.js";
import { useCancelPendingRemoteConnection } from "@/hooks/useCancelPendingRemoteConnection.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useRemoteConnectionForm, type SshConnectionPrefill } from "@/hooks/useRemoteConnectionForm.js";
import { useRemoteConnectionLogs } from "@/hooks/useRemoteConnectionLogs.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import {
  buildRemoteTarget,
  getRemoteWizardStepCopy,
  withDefaultRemoteResourcePackages,
} from "@/lib/remoteConnectionWizard.js";
import {
  getRemoteConnectionCompletionDialogState,
  getRemoteConnectionDirectoryFailureState,
  isRemoteConnectionFlowActive,
  shouldResetRemoteConnectionOnOpen,
} from "@/lib/remoteConnectionDialogState.js";
import { resolveSnapshotHostCommand } from "@/lib/sshHostCommandTarget.js";
import { logger } from "@/logger.js";
import {
  RemoteConnectionConnectingStep,
  RemoteConnectionDirectoryStep,
  RemoteConnectionKindStep,
  RemoteConnectionSettingsStep,
} from "@/RemoteConnectionDialogContent.js";
import {
  RemoteConnectionWizardHeader,
  RemoteConnectionWizardSidebar,
  type RemoteWizardStep,
} from "@/RemoteConnectionWizardChrome.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { RemoteEnvironmentList } from "@/remote-environment/RemoteEnvironmentList.js";
import {
  type RemoteEnvironmentEntry,
} from "@/remote-environment/remoteEnvironmentModel.js";
import { buildRemoteEnvironmentKey, evaluateRemoteEnvironmentLimit } from "@orvlet/shared";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { VariantProps } from "class-variance-authority";

interface RemoteConnectionDialogProps {
  onConnect: (options: RemoteTarget, requestId?: string) => Promise<string>;
  onSelectProject: (sessionId: string, path: string, localWorkspacePath?: string) => Promise<void>;
  onCancelSession: (sessionId: string) => Promise<void>;
  localWorkspacePath?: string;
  trigger?: ReactNode;
  triggerVariant?: VariantProps<typeof buttonVariants>["variant"];
  triggerSize?: VariantProps<typeof buttonVariants>["size"];
  triggerClassName?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTriggerWhenClosed?: boolean;
  remoteWorkspaceSessions?: RemoteWorkspaceSessionEntry[];
  onFlowActiveChange?: (active: boolean) => void;
  onFlowRequestIdChange?: (requestId: string | null) => void;
  preferredKind?: RemoteTarget["kind"];
  preferredWslDistro?: string;
  /** From a confirmed orvlet://ssh link: fills host, user and port; sign-in stays with the user. */
  sshPrefill?: SshConnectionPrefill;
  /** From the same link: the remote folder opened once the connection is ready. */
  autoSelectDirectory?: string;
}

export function RemoteConnectionDialog({
  onConnect,
  onSelectProject,
  onCancelSession,
  localWorkspacePath,
  trigger,
  triggerVariant = "outline",
  triggerSize = "sm",
  triggerClassName,
  open: controlledOpen,
  onOpenChange,
  hideTriggerWhenClosed = false,
  remoteWorkspaceSessions = [],
  onFlowActiveChange,
  onFlowRequestIdChange,
  preferredKind,
  preferredWslDistro,
  sshPrefill,
  autoSelectDirectory,
}: RemoteConnectionDialogProps) {
  const { intl } = useOrvletIntl();
  const confirmDialog = useConfirmDialog();
  const cancelPendingRemoteConnection = useCancelPendingRemoteConnection();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // A changed host key whose old key is in Orvlet's own store can be forgotten by an explicit click.
  const [hostKeyProblem, setHostKeyProblem] = useState<SshHostKeyProblem | null>(null);
  const [hostKeyNotice, setHostKeyNotice] = useState("");
  const platform = useOptionalPlatform();
  // The environment list reads the distributions once per open (row 2568); the settings step keeps
  // its own list, and a platform without WSL (macOS) answers with an empty list.
  const [environmentWslDistros, setEnvironmentWslDistros] = useState<WSLDistro[]>([]);
  const [environmentWslLoading, setEnvironmentWslLoading] = useState(false);
  const [environmentWslError, setEnvironmentWslError] = useState("");
  useEffect(() => {
    const dialogOpen = controlledOpen ?? uncontrolledOpen;
    if (!dialogOpen || !platform?.listWSLDistros) {
      setEnvironmentWslDistros([]);
      setEnvironmentWslError("");
      return;
    }
    let cancelled = false;
    setEnvironmentWslLoading(true);
    setEnvironmentWslError("");
    platform
      .listWSLDistros()
      .then((distros) => {
        if (!cancelled) setEnvironmentWslDistros(distros);
      })
      .catch((distroError: unknown) => {
        if (!cancelled) setEnvironmentWslError(getErrorMessage(distroError));
      })
      .finally(() => {
        if (!cancelled) setEnvironmentWslLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [controlledOpen, uncontrolledOpen, platform?.listWSLDistros]);
  const [validationMessage, setValidationMessage] = useState("");
  const [currentStep, setCurrentStep] = useState<RemoteWizardStep>("kind");
  const [connectedSessionId, setConnectedSessionId] = useState<string | null>(null);
  const [connectingRequestId, setConnectingRequestId] = useState<string | null>(null);
  const [pendingRemoteTarget, setPendingRemoteTarget] = useState<RemoteTarget | null>(null);
  const [selectingDirectory, setSelectingDirectory] = useState(false);
  const selectingDirectoryRef = useRef(false);
  const startingRemoteConnectionRef = useRef(false);
  const resolvingHostCommandRef = useRef(false);
  const { connectionLogs, resetConnectionLogs } = useRemoteConnectionLogs(connectingRequestId);
  const open = controlledOpen ?? uncontrolledOpen;
  const {
    kind,
    host,
    port,
    username,
    sshAuthMethod,
    password,
    privateKeyPath,
    privateKeyPassphrase,
    jumpHosts,
    worktreeFolder,
    hostCommand,
    wslDistro,
    wslUser,
    dockerContainer,
    manualDockerContainer,
    devcontainerWorkspaceFolder,
    devcontainerExecutionHost,
    sshConfigAliases,
    sshConfigAliasesLoading,
    sshConfigAliasesError,
    selectedSshConfigAlias,
    dockerAvailable,
    wslDistros,
    dockerContainers,
    availableKinds,
    setKind,
    setHost,
    setPort,
    setUsername,
    setSshAuthMethod,
    setPassword,
    setPrivateKeyPath,
    setPrivateKeyPassphrase,
    setJumpHosts,
    setWorktreeFolder,
    setHostCommand,
    setWslDistro,
    setWslUser,
    setDockerContainer,
    setManualDockerContainer,
    setDevcontainerWorkspaceFolder,
    setDevcontainerExecutionHost,
    refreshDockerContainers,
    applySshConfigAlias,
    clearSelectedSshConfigAlias,
    currentRuntimeOptionsLoading,
    currentRuntimeOptionsError,
  } = useRemoteConnectionForm({
    open,
    preferredKind,
    preferredWslDistro,
    sshPrefill,
  });
  const directoryBrowserServices = useRemoteWorkspaceSessionStore((state) =>
    connectedSessionId ? (state.sessionsById[connectedSessionId]?.services ?? null) : null,
  );
  const activeRemoteEnvironments = useRemoteWorkspaceSessionStore((state) => state.sessionsById);
  const activeRemoteEnvironmentKeys = useMemo(
    () =>
      new Set(
        Object.values(activeRemoteEnvironments)
          .map((session) => session.target)
          .filter((target): target is RemoteTarget => Boolean(target))
          .map((target) => buildRemoteEnvironmentKey(target)),
      ),
    [activeRemoteEnvironments],
  );
  const baseServices = useBaseWorkspaceServices();
  const flowSnapshot = useMemo(
    () => ({
      currentStep,
      loading,
      connectedSessionId,
    }),
    [connectedSessionId, currentStep, loading],
  );
  const flowActive = isRemoteConnectionFlowActive(flowSnapshot);

  useEffect(() => {
    onFlowActiveChange?.(flowActive);
  }, [flowActive, onFlowActiveChange]);

  const updateConnectingRequestId = useCallback(
    (requestId: string | null) => {
      setConnectingRequestId(requestId);
      onFlowRequestIdChange?.(requestId);
    },
    [onFlowRequestIdChange],
  );

  const applyOpenState = (nextOpen: boolean) => {
    onOpenChange?.(nextOpen);
    if (controlledOpen === undefined) {
      setUncontrolledOpen(nextOpen);
    }
  };

  const resetFeedback = () => {
    setError("");
    setValidationMessage("");
    setHostKeyProblem(null);
    setHostKeyNotice("");
  };

  const hostKeyActions =
    (hostKeyProblem && platform?.forgetSshHostKey) || hostKeyNotice ? (
      <div className="flex flex-wrap items-center gap-3 text-ui-base">
        {hostKeyProblem && platform?.forgetSshHostKey ? (
          <Button type="button" size="sm" variant="secondary" data-testid="ssh-forget-host-key" onClick={() => void handleForgetStoredHostKey()}>
            Forget stored key
          </Button>
        ) : null}
        {hostKeyNotice ? (
          <span data-testid="ssh-host-key-notice" className="text-foreground">
            {hostKeyNotice}
          </span>
        ) : null}
      </div>
    ) : null;

  const handleForgetStoredHostKey = async () => {
    if (!hostKeyProblem || !platform?.forgetSshHostKey) return;
    try {
      const { removed } = await platform.forgetSshHostKey(hostKeyProblem.host, hostKeyProblem.port);
      setHostKeyProblem(null);
      setHostKeyNotice(
        removed > 0
          ? "The stored key was removed. Connect again to check the server's new key before trusting it."
          : "No stored key was found for this host.",
      );
    } catch (forgetError) {
      setHostKeyNotice(`Could not remove the stored key: ${getErrorMessage(forgetError)}`);
    }
  };

  const resetDirectorySelectionState = useCallback(() => {
    selectingDirectoryRef.current = false;
    setSelectingDirectory(false);
  }, []);

  const handleCancelSession = useCallback(
    async (sessionId: string) => {
      try {
        await onCancelSession(sessionId);
      } catch (sessionError) {
        logger.warn("[SSHDialog] Release unconfirmed distance session failed:", {
          sessionId,
          error: sessionError,
        });
      }
    },
    [onCancelSession],
  );

  const closeDialog = useCallback(
    (options?: { preserveSession?: boolean }) => {
      const sessionId = connectedSessionId;
      if (!options?.preserveSession && sessionId) {
        void handleCancelSession(sessionId);
      } else if (!options?.preserveSession && loading && currentStep === "connecting") {
        // While sessionId has not yet returned during the connection process, closing the window only restores the UI; a clear cancellation is added here to make sure the background download sync stops.
        void cancelPendingRemoteConnection(connectingRequestId ?? undefined);
      }
      resetFeedback();
      setLoading(false);
      resetDirectorySelectionState();
      resetConnectionLogs();
      setCurrentStep("kind");
      setConnectedSessionId(null);
      setPendingRemoteTarget(null);
      updateConnectingRequestId(null);
      applyOpenState(false);
    },
    [
      cancelPendingRemoteConnection,
      connectedSessionId,
      connectingRequestId,
      currentStep,
      handleCancelSession,
      loading,
      resetDirectorySelectionState,
      updateConnectingRequestId,
    ],
  );

  const confirmRemoteFlowDiscard = useCallback(async () => {
    if (currentStep === "connecting" && loading) {
      return confirmDialog({
        title: intl.formatMessage({ id: "remote.connectingConfirmTitle" }),
        description: intl.formatMessage({
          id: "remote.connectingConfirmDescription",
        }),
        confirmLabel: intl.formatMessage({ id: "remote.stopConnecting" }),
        cancelLabel: intl.formatMessage({ id: "common.cancel" }),
      });
    }
    if (!connectedSessionId) {
      return true;
    }
    return confirmDialog({
      title: intl.formatMessage({ id: "remote.connectedConfirmTitle" }),
      description: intl.formatMessage({
        id: "remote.connectedConfirmDescription",
      }),
      confirmLabel: intl.formatMessage({ id: "remote.leaveConnectedSession" }),
      cancelLabel: intl.formatMessage({ id: "common.cancel" }),
    });
  }, [confirmDialog, connectedSessionId, currentStep, intl, loading]);

  const handleCloseRequest = useCallback(async () => {
    const confirmed = await confirmRemoteFlowDiscard();
    if (!confirmed) {
      return;
    }
    closeDialog();
  }, [closeDialog, confirmRemoteFlowDiscard]);

  // Row 3030: the operator's cap on linked machines is checked only when a new machine is added.
  const { settings: limitSettings } = useSettings();
  const linkedRemoteEnvironmentKeys = useMemo(() => {
    const keys = new Set(activeRemoteEnvironmentKeys);
    for (const session of remoteWorkspaceSessions) {
      if (session.target) keys.add(buildRemoteEnvironmentKey(session.target as RemoteTarget));
    }
    return keys;
  }, [activeRemoteEnvironmentKeys, remoteWorkspaceSessions]);

  const startRemoteConnection = async (target: RemoteTarget) => {
    const limit = evaluateRemoteEnvironmentLimit({
      max: limitSettings?.maxRemoteEnvironments,
      linkedKeys: linkedRemoteEnvironmentKeys,
      targetKey: buildRemoteEnvironmentKey(target),
    });
    if (!limit.allowed) {
      // The list step shows no validation text, so the refusal is also announced as a toast.
      setValidationMessage(limit.message);
      toast(limit.message, { variant: "warning", durationMs: 10_000 });
      return;
    }
    const nextTarget = withDefaultRemoteResourcePackages(target);

    if (loading || startingRemoteConnectionRef.current) {
      // React does not have time to set the button disabled, so quick repeated clicks will start multiple SSH host processes.
      // A parallel guard is added again at the event entry point, to avoid the same dialog producing multiple deploy flows and mixing their upload progress together.
      return;
    }

    startingRemoteConnectionRef.current = true;
    if (nextTarget.kind === "devcontainer") {
      const hostLabel = nextTarget.sshTarget
        ? `${nextTarget.sshTarget.username}@${nextTarget.sshTarget.host}`
        : intl.formatMessage({ id: "devcontainer.host.local" });
      let accepted = false;
      try {
        accepted = await confirmDialog({
          title: intl.formatMessage(
            { id: "devcontainer.confirmTitle" },
            { workspaceFolder: nextTarget.workspaceFolder },
          ),
          description: intl.formatMessage(
            { id: "devcontainer.confirmDescription" },
            { workspaceFolder: nextTarget.workspaceFolder, host: hostLabel },
          ),
          confirmLabel: intl.formatMessage({ id: "devcontainer.confirmAction" }),
          cancelLabel: intl.formatMessage({ id: "common.cancel" }),
          confirmVariant: "destructive",
        });
      } catch (confirmationError) {
        startingRemoteConnectionRef.current = false;
        setError(getErrorMessage(confirmationError));
        return;
      }
      if (!accepted) {
        startingRemoteConnectionRef.current = false;
        return;
      }
    }

    setPendingRemoteTarget(nextTarget);
    setLoading(true);
    const requestId = createUuid();
    updateConnectingRequestId(requestId);
    resetFeedback();
    resetConnectionLogs();
    setCurrentStep("connecting");
    try {
      const sessionId = await onConnect(nextTarget, requestId);
      const completionState = getRemoteConnectionCompletionDialogState("success");
      setConnectedSessionId(sessionId);
      setCurrentStep(completionState.step);
      applyOpenState(completionState.open);

    } catch (connectError) {
      const completionState = getRemoteConnectionCompletionDialogState("error");
      const errorMessage = getErrorMessage(connectError);
      const hostKeyRefusal = parseSshHostKeyError(
        connectError instanceof Error ? connectError.message : String(connectError),
      );
      setHostKeyProblem(
        hostKeyRefusal?.problem.kind === "changed" && hostKeyRefusal.problem.conflict?.source === "orvlet"
          ? hostKeyRefusal.problem
          : null,
      );
      setError(errorMessage);
      setCurrentStep(completionState.step);
      applyOpenState(completionState.open);

    } finally {
      startingRemoteConnectionRef.current = false;
      setLoading(false);
    }
  };

  const handleConnect = async () => {
    if (loading) {
      // React does not have time to set the button disabled, so quick repeated clicks will start multiple SSH host processes.
      // A parallel guard is added again at the event entry point, to avoid the same dialog producing multiple deploy flows and mixing their upload progress together.
      return;
    }

    if (resolvingHostCommandRef.current) {
      return;
    }
    resolvingHostCommandRef.current = true;
    let hostCommandResult: Awaited<ReturnType<typeof resolveSnapshotHostCommand>>;
    try {
      hostCommandResult = await resolveSnapshotHostCommand(
      {
      kind,
      host,
      port,
      username,
      sshAuthMethod,
      password,
      privateKeyPath,
      privateKeyPassphrase,
      jumpHosts,
      worktreeFolder,
      selectedSshConfigAlias,
      wslDistro,
      wslUser,
      dockerContainer,
      manualDockerContainer,
      devcontainerWorkspaceFolder,
      devcontainerExecutionHost,
      },
      hostCommand,
      platform,
      );
    } catch (resolveError) {
      setValidationMessage(getErrorMessage(resolveError));
      return;
    } finally {
      resolvingHostCommandRef.current = false;
    }
    if ("error" in hostCommandResult) {
      setValidationMessage(
        hostCommandResult.error === "needs-desktop"
          ? intl.formatMessage({ id: "ssh.validation.hostCommandNeedsDesktop" })
          : hostCommandResult.error,
      );
      return;
    }
    const { target: nextTarget, errorMessage } = buildRemoteTarget(intl, hostCommandResult.snapshot);
    if (!nextTarget) {
      // Required-field failures are form validation issues and should not use destructive connection-failure styles.
      // Displaying a validation message helps users see that input was missing rather than that a network connection failed.
      setValidationMessage(errorMessage ?? "Connection failed");
      return;
    }

    resetFeedback();
    await startRemoteConnection(nextTarget);
  };

  // A saved environment (row 2568): a stored session reconnects with its exact target; an alias or
  // WSL distribution that has no stored target yet opens the settings step with its values filled.
  const handleOpenEnvironment = (entry: RemoteEnvironmentEntry) => {
    resetFeedback();
    // A stored workspace reconnects with its exact target; an alias or WSL distribution opens the
    // settings step with its values filled, so a password or a changed host key is still the user's.
    if (entry.target && entry.lastOpenedAt !== undefined) {
      void startRemoteConnection(entry.target);
      return;
    }
    if (entry.kind === "wsl" && entry.distro) {
      setKind("wsl");
      setWslDistro(entry.distro);
      setCurrentStep("settings");
      return;
    }
    const alias = entry.alias ? sshConfigAliases.find((option) => option.alias === entry.alias) : undefined;
    if (alias) {
      setKind("ssh");
      applySshConfigAlias(alias);
    }
    setCurrentStep("settings");
  };

  const handleStartPendingRemoteConnection = useCallback(() => {    if (!pendingRemoteTarget) {
      void handleConnect();
      return;
    }

    void startRemoteConnection(pendingRemoteTarget);
  }, [handleConnect, pendingRemoteTarget, startRemoteConnection]);

  const handleBackToConnection = useCallback(async () => {
    if (!connectedSessionId) {
      return;
    }

    resetFeedback();
    try {
      await onCancelSession(connectedSessionId);
      setConnectedSessionId(null);
      updateConnectingRequestId(null);
      resetConnectionLogs();
      setCurrentStep("settings");
    } catch (sessionError) {
      setError(getErrorMessage(sessionError));
    }
  }, [connectedSessionId, onCancelSession, updateConnectingRequestId]);

  const handleSelectDirectory = useCallback(
    async (path: string) => {
      if (!connectedSessionId || selectingDirectoryRef.current) {
        return;
      }

      // Select the remote directory realpath, then provider and synchronize, session persistence and task-list refresh.
      // Previously these steps had no independent submit state, so the user would see the button not respond; the state is now set at the entry point and a ref is used to prevent duplicate submission.
      selectingDirectoryRef.current = true;
      setSelectingDirectory(true);
      resetFeedback();
      try {
        await onSelectProject(connectedSessionId, path, localWorkspacePath);
        resetConnectionLogs();
        setCurrentStep("kind");
        setConnectedSessionId(null);
        setPendingRemoteTarget(null);
        updateConnectingRequestId(null);
        applyOpenState(false);
      } catch (selectionError) {
        const failureState = getRemoteConnectionDirectoryFailureState({
          connectedSessionId,
          // On failure the event handler only takes the latest snapshot, avoiding a new subscription that repeatedly replaces the Zustand subscription.
          sessionStillRegistered: Boolean(
            useRemoteWorkspaceSessionStore.getState().sessionsById[connectedSessionId],
          ),
        });
        if (!failureState.connectedSessionId) {
          setConnectedSessionId(null);
          setCurrentStep(failureState.step);
          updateConnectingRequestId(null);
        }
        setError(getErrorMessage(selectionError));
      } finally {
        resetDirectorySelectionState();
      }
    },
    [
      connectedSessionId,
      localWorkspacePath,
      onSelectProject,
      resetDirectorySelectionState,
      updateConnectingRequestId,
    ],
  );

  const autoSelectedDirectoryRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoSelectDirectory) {
      autoSelectedDirectoryRef.current = null;
      return;
    }
    if (currentStep !== "directory" || !connectedSessionId || autoSelectedDirectoryRef.current === connectedSessionId) {
      return;
    }
    autoSelectedDirectoryRef.current = connectedSessionId;
    void handleSelectDirectory(autoSelectDirectory);
  }, [autoSelectDirectory, connectedSessionId, currentStep, handleSelectDirectory]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      if (shouldResetRemoteConnectionOnOpen(flowSnapshot)) {
        resetFeedback();
        resetConnectionLogs();
        setCurrentStep("kind");
        setPendingRemoteTarget(null);
      }
      applyOpenState(true);
      return;
    }

    void handleCloseRequest();
  };

  const stepCopy = getRemoteWizardStepCopy(intl, currentStep, kind);

  return (
    <>
      {!hideTriggerWhenClosed ? (
        <Button
          type="button"
          variant={triggerVariant}
          size={triggerSize}
          onClick={() => {
            if (shouldResetRemoteConnectionOnOpen(flowSnapshot)) {
              resetFeedback();
              resetConnectionLogs();
              setCurrentStep("kind");
              setPendingRemoteTarget(null);
            }
            applyOpenState(true);
          }}
          data-testid={TID_SSH_CONNECT_TRIGGER}
          className={triggerClassName}
        >
          {trigger ?? intl.formatMessage({ id: "remote.trigger" })}
        </Button>
      ) : null}
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          showCloseButton={false}
          className="h-[calc(100dvh-1rem)] max-h-168 w-[calc(100vw-1rem)] max-w-4xl overflow-hidden rounded-2xl p-0 md:h-[calc(100vh-6rem)]"
        >
          <div
            data-testid={TID_SSH_DIALOG}
            className="flex h-full min-h-0 flex-col overflow-hidden md:flex-row"
          >
            <RemoteConnectionWizardSidebar currentStep={currentStep} />

            <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-hidden p-4 sm:gap-4 sm:p-6">
              <DialogHeader className="space-y-2">
                <RemoteConnectionWizardHeader
                  title={stepCopy.title}
                  description={stepCopy.description}
                  onMinimize={
                    flowActive
                      ? () => {
                          // When the connection is slow, the user can only close the window, and closing cancels the pending connection and loses the current steps.
                          // It is explicitly turned into a merely hidden dialog: nothing is re-established, the pending connection can still be cancelled, and opening it later restores the current step.
                          applyOpenState(false);
                        }
                      : undefined
                  }
                  onClose={() => {
                    // Closing and unmounting are different. Closing still goes through the confirm and cancel logic, avoiding the disappearance of a session that is connected but has no directory selected.
                    void handleCloseRequest();
                  }}
                />
              </DialogHeader>

              {error && currentStep !== "connecting" ? (
                <div
                  data-testid={TID_SSH_ERROR}
                  // The color suggested for remote connection errors uses the previously referenced token, which is inconsistent with the general state feedback style.
                  // Unifying it to the destructive color is correct, avoiding the impression that the SSH and Docker modes differ.
                  className="flex items-start gap-3 rounded-xl bg-destructive px-4 py-3 text-ui-base text-destructive-foreground"
                >
                  <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" />
                  <div className="flex min-w-0 flex-col gap-2 whitespace-pre-line [overflow-wrap:anywhere]">
                    {error}
                    {hostKeyProblem && platform?.forgetSshHostKey ? (
                      <div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          data-testid="ssh-forget-host-key"
                          onClick={() => void handleForgetStoredHostKey()}
                        >
                          Forget stored key
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {hostKeyNotice && currentStep !== "connecting" ? (
                <div data-testid="ssh-host-key-notice" className="rounded-xl bg-muted px-4 py-3 text-ui-base text-foreground">
                  {hostKeyNotice}
                </div>
              ) : null}

              <div className="w-full min-h-0 flex-1">
                {currentStep === "kind" ? (
                  <RemoteConnectionKindStep
                    kind={kind}
                    availableKinds={availableKinds}
                    onKindChange={setKind}
                    onCancel={() => closeDialog()}
                    onNext={() => {
                      resetFeedback();
                      setCurrentStep("settings");
                    }}
                    environmentList={
                      <RemoteEnvironmentList
                        aliases={sshConfigAliases}
                        distros={environmentWslDistros}
                        sessions={remoteWorkspaceSessions}
                        activeKeys={activeRemoteEnvironmentKeys}
                        loading={sshConfigAliasesLoading || environmentWslLoading}
                        error={sshConfigAliasesError || environmentWslError || undefined}
                        onOpen={handleOpenEnvironment}
                        disabled={loading}
                      />
                    }
                  />
                ) : null}

                {currentStep === "settings" ? (
                  <RemoteConnectionSettingsStep
                    kind={kind}
                    host={host}
                    port={port}
                    username={username}
                    sshAuthMethod={sshAuthMethod}
                    password={password}
                    privateKeyPath={privateKeyPath}
                    privateKeyPassphrase={privateKeyPassphrase}
                    jumpHosts={jumpHosts}
                    worktreeFolder={worktreeFolder}
                    hostCommand={hostCommand}
                    wslDistro={wslDistro}
                    wslUser={wslUser}
                    wslDistros={wslDistros}
                    dockerContainer={dockerContainer}
                    manualDockerContainer={manualDockerContainer}
                    devcontainerWorkspaceFolder={devcontainerWorkspaceFolder}
                    devcontainerExecutionHost={devcontainerExecutionHost}
                    dockerContainers={dockerContainers}
                    dockerAvailable={dockerAvailable}
                    sshConfigAliases={sshConfigAliases}
                    sshConfigAliasesLoading={sshConfigAliasesLoading}
                    sshConfigAliasesError={sshConfigAliasesError}
                    selectedSshConfigAlias={selectedSshConfigAlias}
                    currentRuntimeOptionsLoading={currentRuntimeOptionsLoading}
                    currentRuntimeOptionsError={currentRuntimeOptionsError}
                    remoteWorkspaceSessions={remoteWorkspaceSessions}
                    validationMessage={validationMessage}
                    loading={loading}
                    onBack={() => {
                      resetFeedback();
                      setCurrentStep("kind");
                    }}
                    onHostChange={setHost}
                    onPortChange={setPort}
                    onUsernameChange={setUsername}
                    onSshAuthMethodChange={setSshAuthMethod}
                    onPasswordChange={setPassword}
                    onPrivateKeyPathChange={setPrivateKeyPath}
                    onPrivateKeyPassphraseChange={setPrivateKeyPassphrase}
                    onJumpHostsChange={setJumpHosts}
                    onWorktreeFolderChange={setWorktreeFolder}
                    onHostCommandChange={setHostCommand}
                    onWslDistroChange={setWslDistro}
                    onWslUserChange={setWslUser}
                    onDockerContainerChange={setDockerContainer}
                    onManualDockerContainerChange={setManualDockerContainer}
                    onDevcontainerWorkspaceFolderChange={setDevcontainerWorkspaceFolder}
                    onDevcontainerExecutionHostChange={setDevcontainerExecutionHost}
                    onDockerContainersRefresh={refreshDockerContainers}
                    onApplySshConfigAlias={applySshConfigAlias}
                    onClearSelectedSshConfigAlias={clearSelectedSshConfigAlias}
                    onConnect={() => {
                      void handleConnect();
                    }}
                  />
                ) : null}

                {currentStep === "connecting" ? (
                  <RemoteConnectionConnectingStep
                    kind={kind}
                    logs={connectionLogs}
                    errorMessage={error}
                    loading={loading}
                    onBack={() => {
                      void (async () => {
                        const confirmed = await confirmRemoteFlowDiscard();
                        if (!confirmed) {
                          return;
                        }

                        if (loading) {
                          await cancelPendingRemoteConnection(connectingRequestId ?? undefined);
                          setLoading(false);
                        }
                        resetFeedback();
                        updateConnectingRequestId(null);
                        setCurrentStep("settings");
                      })();
                    }}
                    onRetry={() => {
                      handleStartPendingRemoteConnection();
                    }}
                    errorActions={hostKeyActions}
                  />
                ) : null}

                {currentStep === "directory" ? (
                  <div data-testid={TID_SSH_SUCCESS} className="h-full">
                    <RemoteConnectionDirectoryStep
                      services={directoryBrowserServices}
                      remoteTarget={pendingRemoteTarget}
                      localSkillSyncService={baseServices.skillSyncService}
                      remoteSkillSyncService={directoryBrowserServices?.skillSyncService ?? null}
                      localMcpSyncService={baseServices.mcpSyncService}
                      remoteMcpSyncService={directoryBrowserServices?.mcpSyncService ?? null}
                      localPluginSyncService={baseServices.pluginSyncService}
                      remotePluginSyncService={directoryBrowserServices?.pluginSyncService ?? null}
                      localOrvletAgentService={baseServices.orvletAgentService}
                      remoteOrvletAgentService={directoryBrowserServices?.orvletAgentService ?? null}
                      localWorkspacePath={localWorkspacePath}
                      selecting={selectingDirectory}
                      onSelect={(path) => {
                        void handleSelectDirectory(path);
                      }}
                      onBack={() => {
                        void (async () => {
                          const confirmed = await confirmRemoteFlowDiscard();
                          if (!confirmed) {
                            return;
                          }

                          await handleBackToConnection();
                        })();
                      }}
                      onCancel={() => {
                        void handleCloseRequest();
                      }}
                      onSkillsSynced={async () => undefined}
                      onMcpSynced={async () => undefined}
                      onPluginsSynced={async () => undefined}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export const SSHDialog = RemoteConnectionDialog;
