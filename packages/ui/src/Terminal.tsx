/* eslint-disable max-lines -- The terminal panel owns tabs, split grid, floating pane and dialogs; wave 62 added the agent toolbar. */
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { TerminalNewTabMenu } from "@/terminal/TerminalNewTabMenu.js";
import { TerminalEdgeRail } from "@/terminal/TerminalEdgeRail.js";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { IServiceAccessor } from "@orvlet/services";
import { TID_TERMINAL, TID_TERMINAL_CLOSE_BUTTON } from "@orvlet/shared";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { confirmCloseRunningTerminal, shouldConfirmCloseRunningTerminal } from "@/terminal/terminalCloseConfirmation.js";
import { toast } from "@/components/ui/toast.js";
import type { HibernatedAgentPane } from "@orvlet/shared";
import { removeHibernatedAgent, saveHibernatedAgent } from "@/terminal/terminalHibernation.js";
import { logger } from "@/logger.js";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsList } from "@/components/ui/tabs.js";
import { TerminalPanelToolbar } from "@/terminal/TerminalPanelToolbar.js";
import { TerminalPanelDialogs, type TerminalPanelDialog } from "@/terminal/TerminalPanelDialogs.js";
import { TerminalCockpitDialog } from "@/terminal/TerminalCockpitDialog.js";
import { TerminalTabsDialog } from "@/terminal/TerminalTabsDialog.js";
import { captureTerminalScrollback, deleteTerminalArchive, saveTerminalArchive, terminalArchivePrelude, type TerminalArchive } from "@/terminal/terminalArchives.js";
import { forgetTerminalSessionExtras, setTerminalTabGroupCollapsed, useTerminalTabExtras } from "@/terminal/terminalTabExtras.js";
import { terminalInstanceRegistry, useTerminalInstances } from "@/terminal/terminalInstanceRegistry.js";
import { cockpitStatusOf, registerCockpitFocusHandler, registerCockpitProvider } from "@/terminal/terminalCockpit.js";
import { TerminalSessionArea } from "@/terminal/TerminalSessionArea.js";
import { getPathLeaf } from "@/lib/path.js";
import { TerminalTabTrigger } from "@/terminal/TerminalTabTrigger.js";
import { selectWorkspaceSessions } from "@/terminal/terminalPanelSelectors.js";
import { useTerminalAgentStatus } from "@/terminal/useTerminalAgentStatus.js";
import {
  appendRestoredTerminalSessions,
  closeTerminalSession,
  createTerminalSession,
  createWorkspaceTerminalState, ensureWorkspaceTerminalState,
  exitTerminalSession, formatTerminalTabTitle,
  getNextTerminalSessionIndex, getTerminalSessionCloseAction,
  rebindWorkspaceTerminalServices,
  type TerminalPanelState, type TerminalSessionDescriptor,
} from "@/terminal/terminalPanelState.js";
import { isDisconnectedRemoteServices } from "@/hooks/useWorkspaceServices.js";
import { useTerminalTabControls } from "@/terminal/useTerminalTabControls.js";
import { subscribeTaskSettled } from "@/sidebar-tasks/taskRestEvents.js";

export function Terminal({
  services,
  cwd,
  workspaceIdentity,
  openWorkspaceKeys,
  isVisible,
  isPanelResizing = false,
  onClose,
  onOpenBrowserUrl,
}: {
  services: IServiceAccessor;
  cwd?: string;
  workspaceIdentity?: string;
  openWorkspaceKeys?: string[];
  isVisible: boolean;
  isPanelResizing?: boolean;
  onClose: () => void;
  onOpenBrowserUrl: (url: string) => void;
}) {
  const { intl } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const { settings } = useSettings();
  const requestConfirmation = useConfirmDialog();
  const pendingCloseIdsRef = useRef(new Set<string>());
  const workspaceKey = workspaceIdentity?.trim() || cwd || "__default__";
  const sessionTitle = useCallback(
    (session: TerminalSessionDescriptor) =>
      session.label ??
      formatTerminalTabTitle(
        // A tab started from a shell profile is labelled with the profile's name (row 2486).
        (session.shellProfileId && session.shellLabel) ||
          getPathLeaf(session.cwd ?? "") ||
          intl.formatMessage({ id: "terminal.title" }),
        session.index,
      ),
    [intl],
  );
  const [panelState, setPanelState] = useState<TerminalPanelState>(() => {
    const { session, workspace } = createWorkspaceTerminalState({
      workspaceKey,
      services,
      cwd,
    });
    return {
      sessions: {
        [session.id]: session,
      },
      workspaces: {
        [workspaceKey]: workspace,
      },
    };
  });
  const closePanelAfterExitWorkspaceRef = useRef<string | null>(null);
  // Workbench (specs/terminal-workbench.md): split grid, broadcast input and the tool dialogs.
  const [split, setSplit] = useState(false);
  // Floating pane (specs/terminal-floating-pane.md): one terminal shown above the window until docked again.
  const [floatingId, setFloatingId] = useState<string | null>(null);
  const [broadcast, setBroadcast] = useState(false);
  const [dialog, setDialog] = useState<TerminalPanelDialog>(null);
  const [cockpitOpen, setCockpitOpen] = useState(false);
  const [tabsDialogOpen, setTabsDialogOpen] = useState(false);
  const extras = useTerminalTabExtras(workspaceKey);
  // Workspaces whose waiting background terminals were already turned into tabs (spec: Reattaching).
  const restoredWorkspaceKeysRef = useRef(new Set<string>());

  const panelStateRef = useRef(panelState);
  const handleSessionExitRef = useRef<(sessionId: string, exitCode: number) => void>(() => undefined);
  panelStateRef.current = panelState;
  const handleSessionRestored = useCallback((sessionId: string) => {
    const session = panelStateRef.current.sessions[sessionId];
    if (!session || restoredWorkspaceKeysRef.current.has(session.workspaceKey)) return;
    const restoredWorkspaceKey = session.workspaceKey;
    restoredWorkspaceKeysRef.current.add(restoredWorkspaceKey);
    void session.services.terminalService
      .listBackgroundTerminals({ workspaceKey: restoredWorkspaceKey })
      .then(({ unattached }) => {
        if (unattached <= 0) return;
        logger.info("[Terminal] reopening background terminals", {
          count: unattached,
          workspaceKey: restoredWorkspaceKey,
        });
        setPanelState((latest) =>
          appendRestoredTerminalSessions(latest, {
            workspaceKey: restoredWorkspaceKey,
            services: session.services,
            cwd: session.cwd,
            count: unattached,
          }),
        );
      })
      .catch((error: unknown) =>
        logger.warn("[Terminal] listing background terminals failed", error),
      );
  }, []);

  useEffect(() => {
    if (isDisconnectedRemoteServices(services)) {
      return;
    }

    setPanelState((current) => {
      const rebound = rebindWorkspaceTerminalServices(current, {
        workspaceKey,
        services,
        cwd,
      });
      if (rebound !== current) {
        restoredWorkspaceKeysRef.current.delete(workspaceKey);
      }
      return rebound;
    });
  }, [cwd, services, workspaceKey]);

  useEffect(() => {
    if (!isVisible || isDisconnectedRemoteServices(services)) {
      return;
    }

    // Business logic: terminal sessions are isolated by workspace identity; switching workspaces only changes the visible tab.
    // Do not remove the old workspace's xterm/PTY; avoid long-running commands, since React lifecycle changes would kill them.
    // On PTY exit the last session will be removed; the panel will be reopened next time and a new terminal created through this.
    setPanelState((current) =>
      ensureWorkspaceTerminalState(current, {
        workspaceKey,
        services,
        cwd,
      }),
    );
  }, [cwd, isVisible, services, workspaceKey]);

  useEffect(() => {
    const exitedWorkspaceKey = closePanelAfterExitWorkspaceRef.current;
    if (!exitedWorkspaceKey) {
      return;
    }

    closePanelAfterExitWorkspaceRef.current = null;
    if (exitedWorkspaceKey === workspaceKey) {
      onClose();
    }
  }, [onClose, panelState, workspaceKey]);

  useEffect(() => {
    if (!openWorkspaceKeys) {
      return;
    }

    // The terminal now survives workspace changes, but once a workspace tab is truly closed,
    // the corresponding hidden terminal cannot keep occupying the PTY; the process is still open and must be recycled under this workspace key.
    const retainedWorkspaceKeys = new Set(openWorkspaceKeys);
    retainedWorkspaceKeys.add(workspaceKey);
    setPanelState((current) => {
      const removedWorkspaceKeys = Object.keys(current.workspaces).filter(
        (key) => !retainedWorkspaceKeys.has(key),
      );
      if (removedWorkspaceKeys.length === 0) {
        return current;
      }

      const nextWorkspaces = { ...current.workspaces };
      const nextSessions = { ...current.sessions };
      for (const removedWorkspaceKey of removedWorkspaceKeys) {
        const workspace = nextWorkspaces[removedWorkspaceKey];
        delete nextWorkspaces[removedWorkspaceKey];
        for (const sessionId of workspace?.sessionIds ?? []) {
          delete nextSessions[sessionId];
        }
      }

      return {
        sessions: nextSessions,
        workspaces: nextWorkspaces,
      };
    });
  }, [openWorkspaceKeys, workspaceKey]);

  const handleShellLabelChange = useCallback((sessionId: string, shellLabel: string | null) => {
    setPanelState((current) => {
      const session = current.sessions[sessionId];
      if (!session || session.shellLabel === shellLabel) {
        return current;
      }

      return {
        ...current,
        sessions: {
          ...current.sessions,
          [sessionId]: {
            ...session,
            shellLabel,
          },
        },
      };
    });
  }, []);

  // Row 2696: a name the host kept for a reattached (possibly observed) terminal becomes its tab title.
  const handleTitleChange = useCallback((sessionId: string, label: string) => {
    setPanelState((current) => {
      const session = current.sessions[sessionId];
      if (!session || session.label === label) return current;
      return {
        ...current,
        sessions: { ...current.sessions, [sessionId]: { ...session, label } },
      };
    });
  }, []);

  // Row 2696: names are kept by the terminal host, so every window and a later restart show the same tab name.
  const handleRenameSession = useCallback(
    (sessionId: string, name: string) => {
      const session = panelStateRef.current.sessions[sessionId];
      if (!session) return;
      // The service keys terminals by the id its create returned, not by this panel's session id.
      const terminalId = terminalInstanceRegistry.get(sessionId)?.terminalId;
      if (!terminalId) return;
      void session.services.terminalService
        .rename({ id: terminalId, name })
        .then((label) =>
          setPanelState((current) => {
            const target = current.sessions[sessionId];
            if (!target) return current;
            const next = label ?? undefined;
            if (target.label === next) return current;
            return {
              ...current,
              sessions: { ...current.sessions, [sessionId]: { ...target, label: next } },
            };
          }),
        )
        .catch((error) => logger.warn("[Terminal] rename failed", error));
    },
    [],
  );

  const handleCreateSession = useCallback((shellProfileId?: string) => {
    setPanelState((current) => {
      const ensured = ensureWorkspaceTerminalState(current, {
        workspaceKey,
        services,
        cwd,
      });
      const workspace = ensured.workspaces[workspaceKey];
      if (!workspace) {
        return ensured;
      }

      const session = createTerminalSession({
        workspaceKey,
        services,
        cwd,
        index: getNextTerminalSessionIndex(ensured, workspaceKey),
        ...(shellProfileId ? { shellProfileId } : {}),
      });
      logger.info("[Terminal] create terminal tab", {
        cwd,
        terminalTabId: session.id,
        workspaceKey,
      });

      return {
        sessions: {
          ...ensured.sessions,
          [session.id]: session,
        },
        workspaces: {
          ...ensured.workspaces,
          [workspaceKey]: {
            sessionIds: [...workspace.sessionIds, session.id],
            activeSessionId: session.id,
          },
        },
      };
    });
  }, [cwd, services, workspaceKey]);

  const handleHibernateAgent = useCallback(async () => {
    const activeSessionId = panelStateRef.current.workspaces[workspaceKey]?.activeSessionId;
    const entry = activeSessionId ? terminalInstanceRegistry.get(activeSessionId) : undefined;
    if (!activeSessionId || !entry || !services.terminalService.hibernateAgentPane) {
      toast("Hibernating an agent is not available in this window.");
      return;
    }
    const outcome = await services.terminalService.hibernateAgentPane({ id: entry.terminalId });
    if (!outcome.ok) {
      toast(outcome.message);
      return;
    }
    saveHibernatedAgent(workspaceKey, outcome.pane);
    // The Local Host ended the process; its exit event may not arrive after the terminal was
    // forgotten, so run the ordinary shell-exit path (last tab closes the panel).
    handleSessionExitRef.current(activeSessionId, 0);
    toast(`${outcome.pane.label} hibernated. Wake it from Tabs, Notes and Archives.`);
  }, [services.terminalService]);

  const handleWakeHibernated = useCallback(
    async (pane: HibernatedAgentPane) => {
      try {
        if (!services.terminalService.prepareAgentWake) throw new Error("Waking an agent is not available in this window.");
        const prepared = await services.terminalService.prepareAgentWake(pane);
        removeHibernatedAgent(workspaceKey, pane.id);
        setPanelState((current) => {
          const ensured = ensureWorkspaceTerminalState(current, { workspaceKey, services, cwd });
          const workspace = ensured.workspaces[workspaceKey];
          if (!workspace) return ensured;
          const session = createTerminalSession({
            workspaceKey,
            services,
            cwd: pane.cwd,
            index: getNextTerminalSessionIndex(ensured, workspaceKey),
            label: prepared.title,
            handoffId: prepared.launchId,
          });
          return {
            sessions: { ...ensured.sessions, [session.id]: session },
            workspaces: {
              ...ensured.workspaces,
              [workspaceKey]: { sessionIds: [...workspace.sessionIds, session.id], activeSessionId: session.id },
            },
          };
        });
        toast(`Waking ${pane.label} session ${pane.sessionId}.`);
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error));
      }
    },
    [cwd, services, workspaceKey],
  );

  const handleReopenArchive = useCallback(
    (archive: TerminalArchive) => {
      deleteTerminalArchive(workspaceKey, archive.id);
      setPanelState((current) => {
        const ensured = ensureWorkspaceTerminalState(current, {
          workspaceKey,
          services,
          cwd,
        });
        const workspace = ensured.workspaces[workspaceKey];
        if (!workspace) return ensured;
        const session = createTerminalSession({
          workspaceKey,
          services,
          cwd: archive.cwd || cwd,
          index: getNextTerminalSessionIndex(ensured, workspaceKey),
          label: archive.title,
          restoredScrollback: terminalArchivePrelude(archive),
        });
        return {
          sessions: { ...ensured.sessions, [session.id]: session },
          workspaces: {
            ...ensured.workspaces,
            [workspaceKey]: {
              sessionIds: [...workspace.sessionIds, session.id],
              activeSessionId: session.id,
            },
          },
        };
      });
    },
    [cwd, services, workspaceKey],
  );

  const performCloseSession = useCallback(
    (sessionId: string) => {
      const closing = panelStateRef.current.sessions[sessionId];
      const closingEntry = terminalInstanceRegistry.get(sessionId);
      if (closing && closingEntry) {
        saveTerminalArchive({
          workspaceKey,
          title: sessionTitle(closing),
          cwd: closingEntry.cwd || closing.cwd || "",
          note: extras.notes[sessionId] ?? "",
          scrollback: captureTerminalScrollback(closingEntry),
        });
      }
      forgetTerminalSessionExtras(workspaceKey, sessionId);

      setPanelState((current) => {
        const session = current.sessions[sessionId];
        const next = closeTerminalSession(current, sessionId);
        if (!session || next === current) {
          return current;
        }

        logger.info("[Terminal] close terminal tab", {
          terminalTabId: sessionId,
          workspaceKey: session.workspaceKey,
        });
        return next;
      });
    },
    [extras.notes, sessionTitle, workspaceKey],
  );

  const handleCloseSession = useCallback(
    (sessionId: string) => {
      const closeAction = getTerminalSessionCloseAction(panelStateRef.current, sessionId);
      if (closeAction === "close-panel") {
        // In the previous UI, when only one tab was left and the close button was pressed, the user could not complete the tab closure.
        // Closing the last tab means collapsing the entire panel while keeping its session; keep the close-panel button consistent with the one in the upper right corner.
        logger.info("[Terminal] close terminal panel from last tab", {
          terminalTabId: sessionId,
          workspaceKey,
        });
        onClose();
        return;
      }

      if (closeAction !== "close-session") {
        return;
      }

      const closingEntry = terminalInstanceRegistry.get(sessionId);
      if (!closingEntry || !shouldConfirmCloseRunningTerminal(settings?.confirmCloseRunningTerminal)) {
        performCloseSession(sessionId);
        return;
      }

      if (pendingCloseIdsRef.current.has(sessionId)) {
        return;
      }
      pendingCloseIdsRef.current.add(sessionId);
      void confirmCloseRunningTerminal({
        confirmEnabled: settings?.confirmCloseRunningTerminal,
        getForegroundProcess: () =>
          closingEntry.services.terminalService.getForegroundProcess({ id: closingEntry.terminalId }),
        requestConfirmation,
      })
        .then((confirmed) => {
          if (!confirmed) return;
          if (getTerminalSessionCloseAction(panelStateRef.current, sessionId) !== "close-session") return;
          performCloseSession(sessionId);
        })
        .finally(() => {
          pendingCloseIdsRef.current.delete(sessionId);
        });
    },
    [onClose, performCloseSession, requestConfirmation, settings?.confirmCloseRunningTerminal, workspaceKey],
  );

  // A settled task closes the workspace's terminals that sit at an idle prompt (row 3179). Each tab is
  // archived exactly as a normal close archives it, so its output is kept; a tab with a foreground program
  // is left running.
  const settleCloseRef = useRef<(sessionId: string) => void>(() => undefined);
  settleCloseRef.current = (sessionId) => {
    const current = panelStateRef.current;
    const session = current.sessions[sessionId];
    if (!session) return;
    const entry = terminalInstanceRegistry.get(sessionId);
    if (entry) {
      saveTerminalArchive({
        workspaceKey: session.workspaceKey,
        title: sessionTitle(session),
        cwd: entry.cwd || session.cwd || "",
        note: extras.notes[sessionId] ?? "",
        scrollback: captureTerminalScrollback(entry),
      });
    }
    forgetTerminalSessionExtras(session.workspaceKey, sessionId);
    const action = getTerminalSessionCloseAction(current, sessionId);
    if (action === "close-panel") {
      setPanelState((latest) => exitTerminalSession(latest, sessionId, workspaceKey).state);
      if (session.workspaceKey === workspaceKey) onClose();
    } else if (action === "close-session") {
      setPanelState((latest) => closeTerminalSession(latest, sessionId));
    }
  };
  useEffect(
    () =>
      subscribeTaskSettled((event) => {
        if (event.workspaceKey !== workspaceKey) return;
        const sessionIds = [...(panelStateRef.current.workspaces[workspaceKey]?.sessionIds ?? [])];
        void (async () => {
          for (const sessionId of sessionIds) {
            const entry = terminalInstanceRegistry.get(sessionId);
            if (!entry) continue;
            const foreground = await entry.services.terminalService
              .getForegroundProcess({ id: entry.terminalId })
              .catch(() => ({ busy: true, name: null }));
            if (foreground.busy) continue;
            settleCloseRef.current(sessionId);
            // Let React commit the close before the next tab reads the panel state.
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        })();
      }),
    [workspaceKey],
  );

  const handleSessionExit = useCallback(
    (sessionId: string, exitCode: number) => {
      setPanelState((current) => {
        const exitedWorkspaceKey = current.sessions[sessionId]?.workspaceKey;
        const result = exitTerminalSession(current, sessionId, workspaceKey);
        if (result.action === "none") {
          return current;
        }

        // It is not just xterm's "process has exited"; the descriptor stayed in the tab registry.
        // PTY exit is the end of the session lifecycle and must synchronously remove the tab; only the last tab of the current workspace closes the panel.
        logger.info("[Terminal] auto close exited terminal tab", {
          action: result.action,
          exitCode,
          terminalTabId: sessionId,
          workspaceKey: exitedWorkspaceKey,
        });
        if (result.action === "close-panel") {
          closePanelAfterExitWorkspaceRef.current = exitedWorkspaceKey ?? null;
        }
        return result.state;
      });
    },
    [workspaceKey],
  );

  handleSessionExitRef.current = handleSessionExit;

  const handleActivateSession = useCallback((sessionId: string) => {
    setPanelState((current) => {
      const session = current.sessions[sessionId];
      if (!session) {
        return current;
      }

      const workspace = current.workspaces[session.workspaceKey];
      if (!workspace || workspace.activeSessionId === sessionId) {
        return current;
      }

      return {
        ...current,
        workspaces: {
          ...current.workspaces,
          [session.workspaceKey]: {
            ...workspace,
            activeSessionId: sessionId,
          },
        },
      };
    });
  }, []);

  const { currentSessions, activeSession } = selectWorkspaceSessions(panelState, workspaceKey);

  const { handleReorderSessions, handleTabShortcut } = useTerminalTabControls({
    workspaceKey, setPanelState, sessionIds: currentSessions.map((session) => session.id), activeSessionId: activeSession?.id,
    onOpen: () => handleCreateSession(), onClose: handleCloseSession, onActivate: handleActivateSession,
    importedKeybindings: settings?.terminalKeybindings,
  });
  const agentStatusBySession = useTerminalAgentStatus(
    activeSession?.services ?? currentSessions[0]?.services,
    activeSession?.id,
    isVisible,
  );
  const paneStatusBySession = useTerminalAgentStatus(
    activeSession?.services ?? currentSessions[0]?.services,
    activeSession?.id,
    // The cockpit must keep reporting a background window's status protocol; visibility only affects
    // the tab acknowledgement below, not this map.
    true,
    { allPanes: true, acknowledge: false },
  );
  const allSessions = Object.values(panelState.sessions);
  const terminalEntries = useTerminalInstances();
  const gridActive = split && currentSessions.length > 1;
  const broadcastActive = broadcast && gridActive && isVisible;
  // The cockpit publishes every terminal of this window (including hidden workspace tabs) and
  // focuses the one a cockpit row names (row 2490). A session of another workspace is handled by
  // the dialog switching this window's workspace tab first.
  useEffect(() => {
    const unregisterProvider = registerCockpitProvider(() =>
      allSessions.map((session) => {
        const pane = paneStatusBySession.get(session.id);
        return {
          windowId: "",
          sessionId: session.id,
          terminalId: terminalInstanceRegistry.get(session.id)?.terminalId ?? "",
          workspaceKey: session.workspaceKey,
          label: sessionTitle(session),
          cwd: session.cwd ?? "",
          agent: pane?.agent ?? null,
          status: cockpitStatusOf(pane?.status),
          ...(pane?.message ? { message: pane.message } : {}),
        };
      }),
    );
    const unregisterFocus = registerCockpitFocusHandler((_windowId, terminalId) => {
      const entry = terminalEntries.find((candidate) => candidate.terminalId === terminalId);
      if (!entry) return false;
      const session = panelStateRef.current.sessions[entry.sessionId];
      if (!session || session.workspaceKey !== workspaceKey) return false;
      handleActivateSession(entry.sessionId);
      window.setTimeout(() => {
        entry.focus();
        window.focus();
      }, 0);
      return true;
    });
    return () => {
      unregisterProvider();
      unregisterFocus();
    };
  }, [allSessions, handleActivateSession, paneStatusBySession, sessionTitle, terminalEntries, workspaceKey]);

  // Broadcast input never outlives the grid, the panel or the project it was turned on for.
  useEffect(() => {
    if (!gridActive || !isVisible) setBroadcast(false);
  }, [gridActive, isVisible]);
  useEffect(() => {
    setBroadcast(false);
  }, [workspaceKey, currentSessions.length]);

  // Fix note: closing the panel only tears down the UI, it does not dispose the tab. Actually closing a terminal tab is the close button's job.
  // This way, workspace/task switching or collapsing the panel will not interfere with the current command.
  return (
    <section
      data-testid={TID_TERMINAL}
      onKeyDownCapture={handleTabShortcut}
      className="@container/terminal relative flex h-full min-h-0 flex-col gap-2 overflow-hidden bg-background p-3 pb-2 has-data-[edge-rail=bottom]:pb-9"
    >
      <Tabs
        value={activeSession?.id ?? ""}
        onValueChange={handleActivateSession}
        className="h-full min-h-0 gap-2"
      >
        <div className="flex min-w-0 shrink-0 flex-wrap items-center gap-2 border-b border-border pb-2">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto !scrollbar-hide">
            <TabsList className="flex !h-7 w-max shrink-0 justify-start gap-1 rounded-none bg-transparent p-0">
              {(() => {
                const renderTab = (session: TerminalSessionDescriptor) => {
                  const title = sessionTitle(session);
                  return (
                    <TerminalTabTrigger
                      key={session.id}
                      session={session}
                      title={title}
                      closeLabel={intl.formatMessage({ id: "terminal.closeTab" }, { title })}
                      isActive={session.id === activeSession?.id}
                      agent={agentStatusBySession.get(session.id) ?? null}
                      note={extras.notes[session.id] ?? ""}
                      onClose={handleCloseSession}
                      onReorder={handleReorderSessions}
                    />
                  );
                };
                const groupedIds = new Set(extras.groups.flatMap((group) => group.sessionIds));
                const ungrouped = currentSessions.filter((session) => !groupedIds.has(session.id));
                return (
                  <>
                    {ungrouped.map(renderTab)}
                    {extras.groups.map((group) => {
                      const members = group.sessionIds
                        .map((id) => currentSessions.find((session) => session.id === id))
                        .filter((session): session is TerminalSessionDescriptor => Boolean(session));
                      if (members.length === 0) return null;
                      return (
                        <Fragment key={group.id}>
                          <button
                            type="button"
                            data-testid="terminal-group-header"
                            data-group-id={group.id}
                            aria-expanded={!group.collapsed}
                            title={group.collapsed ? `Expand ${group.name}` : `Collapse ${group.name}`}
                            className="inline-flex !h-7 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-ui-sm text-foreground-subtle hover:bg-hover hover:text-foreground"
                            onClick={() => setTerminalTabGroupCollapsed(workspaceKey, group.id, !group.collapsed)}
                          >
                            {group.collapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
                            <span className="max-w-40 truncate">{group.name}</span>
                            <span className="text-ui-xs">{members.length}</span>
                          </button>
                          {group.collapsed ? null : members.map(renderTab)}
                        </Fragment>
                      );
                    })}
                  </>
                );
              })()}
            </TabsList>
            {!isOfficeMode && <TerminalNewTabMenu onCreate={handleCreateSession} />}
          </div>

          <div className="order-3 w-full min-w-0 @min-[640px]/terminal:order-none @min-[640px]/terminal:w-auto">
            <TerminalPanelToolbar
              activeSessionId={activeSession?.id ?? null}
              terminalCount={currentSessions.length}
              split={gridActive}
              onToggleSplit={() => setSplit((value) => !value)}
              broadcast={broadcastActive}
              onToggleBroadcast={() => setBroadcast((value) => !value)}
              floating={Boolean(activeSession && floatingId === activeSession.id)}
              onToggleFloat={() => setFloatingId((current) => (activeSession && current !== activeSession.id ? activeSession.id : null))}
              onOpenWorkflows={() => setDialog("workflows")}
              onOpenClips={() => setDialog("clips")}
              onOpenOverview={() => setDialog("overview")}
              onOpenCockpit={() => setCockpitOpen(true)}
              onOpenTabs={() => setTabsDialogOpen(true)}
              onHibernateAgent={activeSession && agentStatusBySession.get(activeSession.id)?.agent ? () => void handleHibernateAgent() : undefined}
              agent={activeSession ? (agentStatusBySession.get(activeSession.id) ?? null) : null}
            />
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="icon-md"
              variant="ghost"
              onClick={onClose}
              data-testid={TID_TERMINAL_CLOSE_BUTTON}
              title={intl.formatMessage({ id: "terminal.close" })}
              aria-label={intl.formatMessage({ id: "terminal.close" })}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        <TerminalSessionArea
          sessions={allSessions.map((session) => ({ ...session, title: sessionTitle(session) }))}
          workspaceKey={workspaceKey}
          activeSessionId={activeSession?.id ?? null}
          gridSessionIds={currentSessions.map((session) => session.id)}
          gridActive={gridActive}
          floatingSessionId={floatingId}
          onDock={() => setFloatingId(null)}
          broadcastActive={broadcastActive}
          isVisible={isVisible}
          isPanelResizing={isPanelResizing}
          onActivate={handleActivateSession}
          onShellLabelChange={handleShellLabelChange}
          onExit={handleSessionExit}
          onOpenBrowserUrl={onOpenBrowserUrl}
          onRestored={handleSessionRestored}
          onTitleChange={handleTitleChange}
          predictiveEchoEnabled={settings?.terminalPredictiveEcho !== false}
        />
      </Tabs>
      <TerminalEdgeRail sessions={currentSessions.map((session) => ({ id: session.id, title: sessionTitle(session) }))} activeSessionId={activeSession?.id ?? ""} gridActive={gridActive} onActivate={handleActivateSession} onFold={onClose} onCreatePane={() => { setSplit(true); handleCreateSession(); }} />
      <TerminalCockpitDialog open={cockpitOpen} onOpenChange={setCockpitOpen} />
      <TerminalTabsDialog
        open={tabsDialogOpen}
        onOpenChange={setTabsDialogOpen}
        workspaceKey={workspaceKey}
        sessions={currentSessions.map((session) => ({
          id: session.id,
          title: sessionTitle(session),
          ...(session.label ? { customName: session.label } : {}),
        }))}
        onReopenArchive={handleReopenArchive}
        onWakeHibernated={handleWakeHibernated}
        onRename={handleRenameSession}
      />
      <TerminalPanelDialogs
        dialog={dialog}
        onClose={() => setDialog(null)}
        workspacePath={cwd}
        workspaceKey={workspaceKey}
        activeSessionId={activeSession?.id ?? null}
      />
    </section>
  );
}
