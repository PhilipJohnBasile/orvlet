// Ledger row 816: one desktop window's remote workspace renderer, rendered in a DOM with the
// production hook `useRemoteWorkspaceHistory` (the owner of the sidebar Reconnect, the connection
// dialog's connect and choose-folder handlers, restore and persistence). Tests drive it exactly as
// the UI does: `reconnect` is the sidebar Reconnect button (`onReconnectRemoteWorkspace(key)`),
// `openFromDialog` is the SSH/Docker/Dev Container dialog (`onConnect` then `onSelectProject`).
// The caller supplies the platform (the preload bridge) and answers confirmation dialogs. React runs
// with its normal scheduler (not act()), as in the app: toasts and re-renders happen on their own.
import { testDom } from "./domGlobals.js";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  AppSettings,
  IPlatformService,
  RemoteConnectionRuntimeLog,
  RemoteSessionClosedEvent,
  RemoteTarget,
  RemoteWorkspaceSessionEntry,
} from "@orvlet/shared";
import type { IServiceAccessor } from "@orvlet/services";
import { OrvletIntlProvider, useOrvletIntl } from "../src/i18n/IntlProvider.js";
import { buildWorkspaceSessionKey } from "../src/lib/remoteWorkspaceHistory.js";
import { useRemoteWorkspaceHistory } from "../src/root/useRemoteWorkspaceHistory.js";
import {
  useConfirmDialogStore,
  type ConfirmDialogRequest,
} from "../src/store/confirmDialogStore.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import {
  createTabStore,
  isWorkspaceTab,
  type TabStore,
  type WorkspaceTabState,
} from "../src/store/tabStore.js";

(globalThis as unknown as { React: typeof React }).React = React;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
// The intl provider keeps the English preference in browser storage.
for (const name of ["localStorage", "sessionStorage"] as const) {
  if (!(name in globalThis)) {
    Object.defineProperty(globalThis, name, { value: testDom.window[name], configurable: true });
  }
}

/** The preload bridge operations the remote workspace renderer uses. */
export type RemoteWorkspacePlatform = Pick<
  IPlatformService,
  "connectRemote" | "bindRemoteWorkspaceSessionContext" | "disposeRemoteSession"
> &
  Partial<Pick<IPlatformService, "cancelPendingRemoteConnection" | "forgetSshHostKey">>;

type RemoteWorkspaceHistory = ReturnType<typeof useRemoteWorkspaceHistory>;

export interface RemoteWorkspaceWindow {
  tabStoreApi: TabStore;
  /** Every confirmation dialog the window asked (Dev Container start, unknown SSH host key). */
  confirmations: ConfirmDialogRequest[];
  workspaceTabs(): WorkspaceTabState[];
  tabFor(workspaceIdentity: string): WorkspaceTabState | undefined;
  /** The window's remote workspace history (what it persists to settings.json). */
  savedEntries(): RemoteWorkspaceSessionEntry[];
  savedEntry(workspaceIdentity: string): RemoteWorkspaceSessionEntry | undefined;
  /** The sidebar Reconnect button of the disconnected tab with this identity. */
  reconnect(workspaceIdentity: string): Promise<void>;
  /** The connection dialog: connect the target, then choose `folder`. */
  openFromDialog(
    target: RemoteTarget,
    folder: string,
  ): Promise<{ remoteSessionId: string; workspaceIdentity: string }>;
  /** Main reported that a remote session closed (`platform.onRemoteSessionClosed`). */
  emitRemoteSessionClosed(event: RemoteSessionClosedEvent): Promise<void>;
  /** Main forwarded a connection log (`platform.onRemoteConnectionLog`), e.g. the keeper state of a connection. */
  emitConnectionLog(entry: Partial<RemoteConnectionRuntimeLog> & { message: string }): void;
  /** The settings JSON as the window has written it (tabs and remote history). */
  settingsJson(): string;
  /** Closes the window's renderer (the Host side is closed by the caller). */
  unmount(): Promise<void>;
}

export async function mountRemoteWorkspaceWindow(params: {
  settingsJson: string;
  platform: RemoteWorkspacePlatform;
  answerConfirmation: (request: ConfirmDialogRequest) => boolean;
  loadCredential?: (key: string) => Promise<string | null>;
}): Promise<RemoteWorkspaceWindow> {
  const tabStoreApi = createTabStore(null);
  let settings = JSON.parse(params.settingsJson) as AppSettings;
  const credentials = new Map<string, string>();
  const services = {
    settingService: {
      update: async (patch: Partial<AppSettings>) => {
        settings = { ...settings, ...patch };
      },
    },
    credentialService: {
      load: async (key: string) =>
        (await params.loadCredential?.(key)) ?? credentials.get(key) ?? null,
      save: async (key: string, value: string) => {
        credentials.set(key, value);
      },
      delete: async (key: string) => {
        credentials.delete(key);
      },
    },
    fileService: {},
  } as unknown as IServiceAccessor;
  const closedListeners = new Set<(event: RemoteSessionClosedEvent) => void>();
  const logListeners = new Set<(entry: RemoteConnectionRuntimeLog) => void>();
  const platform = {
    ...params.platform,
    onRemoteSessionClosed: (listener: (event: RemoteSessionClosedEvent) => void) => {
      closedListeners.add(listener);
      return () => {
        closedListeners.delete(listener);
      };
    },
    onRemoteConnectionLog: (listener: (entry: RemoteConnectionRuntimeLog) => void) => {
      logListeners.add(listener);
      return () => {
        logListeners.delete(listener);
      };
    },
  } as unknown as IPlatformService;

  const confirmations: ConfirmDialogRequest[] = [];
  const unsubscribeConfirm = useConfirmDialogStore.subscribe((state) => {
    const pending = state.pendingRequest;
    if (!pending || confirmations.includes(pending)) return;
    confirmations.push(pending);
    const answer = params.answerConfirmation(pending);
    queueMicrotask(() => useConfirmDialogStore.getState().settleConfirmation(answer));
  });

  const latest: { history?: RemoteWorkspaceHistory } = {};
  function WindowRemoteWorkspaces() {
    const { intl } = useOrvletIntl();
    latest.history = useRemoteWorkspaceHistory({
      intl,
      services,
      platform,
      supportsSettings: true,
      tabStoreApi,
      activateTabByPath: (path, options) => tabStoreApi.getState().activateTabByPath(path, options),
      addTab: (path, options) => {
        tabStoreApi.getState().addTab(path, options);
      },
    });
    return null;
  }

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  root.render(
    <OrvletIntlProvider>
      <WindowRemoteWorkspaces />
    </OrvletIntlProvider>,
  );
  // Mounted once the hook rendered and its effects subscribed to Main's session-closed events.
  const mountDeadline = Date.now() + 5_000;
  while (!latest.history || closedListeners.size === 0) {
    if (Date.now() > mountDeadline) throw new Error("the remote workspace renderer did not mount");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const history = (): RemoteWorkspaceHistory => {
    if (!latest.history) throw new Error("the remote workspace renderer is not mounted");
    return latest.history;
  };
  // App start: Root restores the saved session before anything else.
  await history().restorePersistedSession(settings);

  const workspaceTabs = () => tabStoreApi.getState().tabs.filter(isWorkspaceTab);
  const savedEntries = () =>
    (settings.lastWorkspaceSession ?? []).filter(
      (entry): entry is RemoteWorkspaceSessionEntry => entry.kind === "remote",
    );

  return {
    tabStoreApi,
    confirmations,
    workspaceTabs,
    tabFor: (workspaceIdentity) =>
      workspaceTabs().find((tab) => tab.workspaceIdentity === workspaceIdentity),
    savedEntries,
    savedEntry: (workspaceIdentity) =>
      savedEntries().find((entry) => entry.workspaceIdentity === workspaceIdentity),
    reconnect: async (workspaceIdentity) => {
      const tab = workspaceTabs().find(
        (candidate) => candidate.workspaceIdentity === workspaceIdentity,
      );
      if (!tab) throw new Error(`no sidebar row for ${workspaceIdentity}`);
      // WorkspaceSidebarItem: onReconnectRemoteWorkspace(buildWorkspaceSessionKey(tab)).
      await history().handleReconnectRemoteWorkspace(buildWorkspaceSessionKey(tab));
    },
    openFromDialog: async (target, folder) => {
      // SSHDialog: sessionId = await onConnect(target, requestId); then onSelectProject(sessionId, path).
      const remoteSessionId = await history().handleConnectRemote(target, crypto.randomUUID());
      await history().handleSelectRemoteProject(remoteSessionId, folder);
      const tab = workspaceTabs().find(
        (candidate) => candidate.remoteSessionId === remoteSessionId,
      );
      if (!tab?.workspaceIdentity)
        throw new Error(`the dialog opened no tab for ${remoteSessionId}`);
      return { remoteSessionId, workspaceIdentity: tab.workspaceIdentity };
    },
    emitConnectionLog: (entry) => {
      for (const listener of logListeners) {
        listener({
          label: "window-host-1",
          level: "info",
          source: "window-host-controller",
          timestamp: "00:00:00",
          ...entry,
        });
      }
    },
    emitRemoteSessionClosed: async (event) => {
      for (const listener of closedListeners) listener(event);
      await new Promise((resolve) => setTimeout(resolve, 20));
    },
    settingsJson: () =>
      JSON.stringify({ ...settings, ...history().buildPersistedTabPatch(tabStoreApi.getState()) }),
    unmount: async () => {
      unsubscribeConfirm();
      root.unmount();
      container.remove();
      // The renderer's remote session registry is per window; a restarted window starts empty.
      useRemoteWorkspaceSessionStore.setState({
        sessionsById: {},
        sessionIdByWorkspacePath: {},
        sessionIdByWorkspaceIdentity: {},
      });
    },
  };
}
