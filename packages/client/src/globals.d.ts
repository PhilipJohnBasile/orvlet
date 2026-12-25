import type {
  DesktopCommandId,
  DesktopZoomState,
  DesktopWindowChromeState,
  DesktopTitleBarTheme,
  AppSettings,
  BrowserViewOperationPayload,
  BrowserGuestAttachResult,
  BrowserViewScreenshotSurfacePreparePayload,
  BrowserViewScreenshotSurfaceReadyPayload,
  BrowserViewScreenshotSurfaceReleasePayload,
  BrowserViewViewportChangedPayload,
  BrowserViewCloseTabNotification,
  BrowserViewCloseTabRequest,
  BrowserViewResidencyReportPayload,
  BrowserViewResidencyTransitionPayload,
  BrowserViewRestoredTabShell,
  BrowserViewRestoreTabsRequest,
  BrowserViewportSize,
  BrowserTemporarySessionEndRequest,
  BrowserTemporarySessionEndResult,
  BrowserTemporarySessionOpenRequest,
  BrowserTemporarySessionOpenResult,
  BrowserTemporarySessionPromoteRequest,
  BrowserTemporarySessionPromoteResult,
  ChromeBrowserDataImportResult,
  DockerContainerInfo,
  EmbeddedBrowserOpenUrlRequest,
  EditorInfo,
  Locale,
  OAuthStateRegistration,
  RemoteConnectionRuntimeLog,
  RemoteSessionClosedEvent,
  RemoteTarget,
  SSHConfigAliasOption,
  TaskNotificationPayload,
  WindowScreenshotResult,
  EmbeddedBrowserDataClearResult,
  WSLDistro,
  OpenInEditorOptions,
} from "@orvlet/shared";

/**
 * window.orvlet type definition — includes only the main platform operations needed in the process
 *
 * Management has moved to ICredentialService (via RPC), no longer through this interface.
 */
declare global {
  interface Window {
    orvlet: {
      connectRemote(
        options: RemoteTarget,
        requestId?: string,
        context?: {
          workspacePath: string;
          workspaceIdentity?: string;
          connectTrigger?: import("@orvlet/shared").RemoteWorkspaceConnectTrigger;
        },
      ): Promise<{ success: boolean; error?: string; sessionId?: string }>;
      /** Cancel the remote connection that the current window has not yet finished establishing */
      cancelPendingRemoteConnection?(requestId?: string): Promise<void>;
      /** Remove a host's keys from Orvlet's own SSH known_hosts store */
      forgetSshHostKey?(host: string, port: number): Promise<{ removed: number }>;
      /** Canonical workspace context for the connected remote logical session */
      bindRemoteWorkspaceSessionContext?(context: {
        remoteSessionId: string;
        workspacePath: string;
        workspaceIdentity?: string;
      }): Promise<BrowserGuestAttachResult>;
      /** Release the remote session in the current window */
      disposeRemoteSession(sessionId: string): Promise<void>;
      /** Check whether the Docker daemon on the machine is available */
      isDockerAvailable(): Promise<boolean>;
      /** List the available WSL distributions on the machine */
      listWSLDistros(): Promise<WSLDistro[]>;
      /** List the currently connected Docker containers */
      listDockerContainers(): Promise<DockerContainerInfo[]>;
      /** List the current machine's SSH config; it can be used to quickly fill in table aliases */
      listSSHConfigAliases(): Promise<SSHConfigAliasOption[]>;
      /** Run the SSH form's Host command and return the host its output names */
      resolveSshHostCommand(request: { command: string; username?: string }): Promise<import("@orvlet/shared").SshHostCommandResolution>;
      /** Renderer logs passed over IPC to the unified storage in the main process */
      log(level: "info" | "warn" | "error", args: unknown[]): void;
      /** Open the system directory picker; returns the selected path or null */
      selectDirectory(): Promise<string | null>;
      /** Open the system file picker; returns the selected file path or null */
      selectFile(): Promise<string | null>;
      /** Open the system multi-file picker; returns the selected file paths, or an empty array when cancelled */
      selectFiles?(): Promise<string[]>;
      /** Save a file via the system's native dialog */
      saveFile?(
        payload: import("@orvlet/shared").SaveFileRequest,
      ): Promise<import("@orvlet/shared").SaveFileResult>;
      /** Print the current page to PDF media output (Chromium print engine, vector text) */
      printPageToPdf?(): Promise<import("@orvlet/shared").PrintPageToPdfResult>;
      /** Artifact and MCP App sandbox (specs/artifacts.md) */
      artifacts?: import("@orvlet/shared/artifacts").IArtifactPlatform;
      /** Resolve the real local path of a Web file dragged in from the system/document */
      getPathForFile?(file: File): string | null;
      /** Subscribe to the remote connection process log in the current window and return disposer */
      onRemoteConnectionLog(handler: (entry: RemoteConnectionRuntimeLog) => void): () => void;
      /** subscribe to the remote workspace session Closed the event and returned disposer */
      onRemoteSessionClosed(handler: (event: RemoteSessionClosedEvent) => void): () => void;
      /** Check if the directory is open in other windows */
      activateOrSetWorkspace?(path: string): Promise<{ activated: boolean }>;
      /** Sync the current window tab of workspace The path to main process */
      syncWindowTabs(paths: string[]): void;
      /** Sync the current window unread task counted to main process */
      syncWindowUnreadCount(count: number): void;
      syncActiveTaskSession(sessionId: string | null): void;
      /** Sync needs main Immediate process perception of application settings */
      syncAppSettings?(patch: Partial<AppSettings>): void;
      /** Registered main The process requires focus on the designation workspace tab Return and Return disposer */
      onFocusTab(handler: (path: string) => void): () => void;
      /** Registered main The process triggers new buildings tab Return and Return disposer */
      onNewTab(handler: () => void): () => void;
      /** Registration of built-in browsers webview Request to open a new page and return disposer */
      onOpenBrowserUrl?(handler: (request: EmbeddedBrowserOpenUrlRequest) => void): () => void;
      onBrowserViewReady?(
        handler: (payload: {
          workspaceKey: string;
          remoteSessionId?: string;
          sessionId: string;
          tabId: string;
          browserId: string;
          browserGeneration: number;
        }) => void,
      ): () => void;
      onBrowserViewOperation?(handler: (payload: BrowserViewOperationPayload) => void): () => void;
      onBrowserCredentialFillPrompt?(
        handler: (payload: import("@orvlet/shared").BrowserCredentialFillPromptPayload) => void,
      ): () => void;
      onBrowserCredentialGuard?(
        handler: (payload: import("@orvlet/shared").BrowserCredentialGuardPayload) => void,
      ): () => void;
      submitBrowserCredentialFill?(
        request: import("@orvlet/shared").BrowserCredentialFillSubmitRequest,
      ): Promise<{ filled: boolean }>;
      getBrowserCredentialSavedAccounts?(
        requestId: string,
      ): Promise<import("@orvlet/shared").BrowserSavedAccounts>;
      fillBrowserCredentialFromSaved?(
        request: import("@orvlet/shared").BrowserCredentialFillFromSavedRequest,
      ): Promise<import("@orvlet/shared").BrowserCredentialFillFromSavedResult>;
      resumeBrowserCredentialAccess?(
        request: import("@orvlet/shared").BrowserCredentialAccessResumeRequest,
      ): Promise<{ resumed: boolean }>;
      // Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)").
      enrollBrowserAttentionSupervision?(
        request: import("@orvlet/shared").BrowserAttentionSupervisionEnrollRequest,
      ): Promise<import("@orvlet/shared").BrowserAttentionSupervisionState>;
      resumeBrowserAttentionSupervision?(
        request: import("@orvlet/shared").BrowserAttentionSupervisionResumeRequest,
      ): Promise<{ resumed: boolean; refusal?: string; state: import("@orvlet/shared").BrowserAttentionSupervisionState }>;
      queryBrowserAttentionSupervision?(
        request: import("@orvlet/shared").BrowserAttentionSupervisionQueryRequest,
      ): Promise<import("@orvlet/shared").BrowserAttentionSupervisionState>;
      onBrowserAttentionSupervisionState?(
        handler: (payload: import("@orvlet/shared").BrowserAttentionSupervisionState) => void,
      ): () => void;
      onBrowserViewVisibility?(
        handler: (payload: {
          visible: boolean;
          workspaceKey: string;
          remoteSessionId: string | undefined;
          sessionId: string;
          tabId?: string;
          browserId: string;
          browserGeneration: number;
        }) => void,
      ): () => void;
      onBrowserViewViewportChanged?(
        handler: (payload: BrowserViewViewportChangedPayload) => void,
      ): () => void;
      onBrowserViewScreenshotSurfacePrepare?(
        handler: (payload: BrowserViewScreenshotSurfacePreparePayload) => void,
      ): () => void;
      onBrowserViewScreenshotSurfaceRelease?(
        handler: (payload: BrowserViewScreenshotSurfaceReleasePayload) => void,
      ): () => void;
      browserViewScreenshotSurfaceReady?(payload: BrowserViewScreenshotSurfaceReadyPayload): void;
      onBrowserViewCloseTab?(
        handler: (payload: BrowserViewCloseTabNotification) => void,
      ): () => void;
      onBrowserViewSuspend?(
        handler: (payload: BrowserViewResidencyTransitionPayload) => void,
      ): () => void;
      onBrowserViewRestore?(
        handler: (payload: BrowserViewResidencyTransitionPayload) => void,
      ): () => void;
      /** Registered main The process triggers the rebound of new construction tasks, returning disposer */
      onNewTask(handler: () => void): () => void;
      /** Registered main Process triggers return to open workspace, returns disposer */
      onOpenWorkspace?(handler: () => void): () => void;
      /** Native menu item → window shortcut command id */
      onWindowShortcutCommand?(handler: (commandId: string) => void): () => void;
      /** Registered main The process passed deep link Opens the echo of the local workspace directory directly, returns disposer */
      onOpenWorkspacePath?(handler: (path: string) => void): () => void;
      /** Register window full screen status changes back, return disposer */
      onWindowFullscreenChanged(handler: (isFullscreen: boolean) => void): () => void;
      /** Read the window to maximize the state and the system’s original corner capacity */
      getDesktopWindowChromeState?(): Promise<DesktopWindowChromeState>;
      /** Subscribe window upgrading state and system original corner capacity changes */
      onDesktopWindowChromeStateChanged?(
        handler: (state: DesktopWindowChromeState) => void,
      ): () => void;
      /** Read the current desktop window page scattered archives */
      getDesktopZoomLevel?(): Promise<DesktopZoomState>;
      /** Subscribe to the current desktop window page shortened archive changes */
      onDesktopZoomLevelChanged?(handler: (state: DesktopZoomState) => void): () => void;
      /** Registered user click the system notification after jumping to the corresponding task reboot, return disposer */
      onTaskNotificationClick(handler: (taskId: string) => void): () => void;
      /** Open outside URL */
      openExternal(url: string): Promise<{ opened: boolean }>;
      /** Open the specified route in the System File Manager */
      openInFileManager(path: string): Promise<{ success: boolean; error?: string }>;
      /** Use the system default application to open local files */
      openExternalFile(path: string): Promise<{ success: boolean; error?: string }>;
      /** Reported OAuth state used deep link by Router */
      /** Registered OAuth deep link Return, Return disposer */
      /** Registered Payment deep link Return, Return disposer */
      /** Notification main process renderer Ready to */
      notifyRendererReady(): void;
      /** System Notifications that match the task status */
      showTaskNotification(payload: TaskNotificationPayload): void;
      confirmHighRiskApproval?(
        request: import("@orvlet/shared").HighRiskApprovalVerificationRequest,
      ): Promise<import("@orvlet/shared").HighRiskApprovalVerificationResult>;
      /** Export log: packaging ~/.orvlet/v2 and external agent The Diary zip and in Finder Showing in */
      exportLogs(): Promise<{
        success: boolean;
        path?: string;
        error?: string;
      }>;
      /** Cut the current window to use for error feedback to carry a live image */
      captureBrowserGuestPage?(
        payload: import("@orvlet/shared").CaptureBrowserGuestPageRequest,
      ): Promise<import("@orvlet/shared").CaptureBrowserGuestPageResult>;
      getLocalBrowserPreviewResources?(
        payload: import("@orvlet/shared").BrowserPreviewResources,
      ): Promise<string[]>;
      loadLocalBrowserPreview?(
        payload: import("@orvlet/shared").BrowserPreviewNavigation,
      ): Promise<void>;
      captureWindowScreenshot?(): Promise<WindowScreenshotResult | null>;
      browserViewAttachGuest?(payload: {
        key: string;
        webContentsId: number;
        active?: boolean;
        workspaceKey?: string;
        remoteSessionId?: string;
        sessionId?: string;
        residencyGeneration?: number;
      }): Promise<void>;
      /** rebuilt `<webview>` The previous main Precisely Closed Old guest of CDP. */
      browserViewDetachGuest?(payload: { key: string; webContentsId: number }): Promise<boolean>;
      browserViewCloseTab?(payload: BrowserViewCloseTabRequest): Promise<void>;
      /** Opens an explicitly temporary signed-out browser session (specs/browser-use.md). */
      browserViewOpenTemporarySession?(
        payload: BrowserTemporarySessionOpenRequest,
      ): Promise<BrowserTemporarySessionOpenResult>;
      /** Ends a temporary session this window opened; Main discards its storage now. */
      browserViewEndTemporarySession?(
        payload: BrowserTemporarySessionEndRequest,
      ): Promise<BrowserTemporarySessionEndResult>;
      /** The explicit choice that copies a temporary session's site cookies into the regular profile. */
      browserTemporarySessionPromote?(
        payload: BrowserTemporarySessionPromoteRequest,
      ): Promise<BrowserTemporarySessionPromoteResult>;
      browserViewReportResidency?(payload: BrowserViewResidencyReportPayload): Promise<void>;
      browserViewSuspendReady?(payload: { tabId: string; generation: number }): Promise<void>;
      browserViewEnsureResident?(payload: BrowserViewCloseTabRequest): Promise<void>;
      browserViewRestoreTabs?(
        payload: BrowserViewRestoreTabsRequest,
      ): Promise<BrowserViewRestoredTabShell[]>;
      /** renderer Freedom to write main. */
      browserViewUpdateViewport?(payload: {
        tabId: string;
        viewport: BrowserViewportSize | null;
      }): Promise<void>;
      /** Emulate prefers-color-scheme for one browser tab; null restores the system scheme. */
      browserViewSetColorScheme?(
        payload: import("@orvlet/shared").BrowserViewSetColorSchemeRequest,
      ): Promise<void>;
      /** Report whether the user is actively picking or annotating an element in a browser tab. */
      browserViewSetHumanPicking?(
        payload: import("@orvlet/shared").BrowserViewSetHumanPickingRequest,
      ): Promise<void>;
      /** One-time import of browser cookies (and Chromium LocalStorage) into built-in browser data. */
      importChromeBrowserData?(
        request?: import("@orvlet/shared").BrowserDataImportRequest,
      ): Promise<ChromeBrowserDataImportResult>;
      /** Clean the built-in browser cache or all site data. */
      clearEmbeddedBrowserData?(mode: "cache" | "all"): Promise<EmbeddedBrowserDataClearResult>;
      /** Register Application Language Change, Return disposer */
      onApplicationLocaleChanged?(callback: (locale: Locale) => void): () => void;
      /** Subscribe to main Process Modification settings The following notification */
      onSettingsChanged?(callback: () => void): () => void;
      /** Find out the number of sessions on the desktop */
      getDesktopSessionActivity?(): Promise<{
        runningAgentSessionCount: number;
      }>;
      /** Get the installed editor/Terminal list (including icons) */
      getInstalledEditors(): Promise<EditorInfo[]>;
      /** Open the route with the specified editor */
      openInEditor(
        editorId: string,
        path: string,
        options?: OpenInEditorOptions,
      ): Promise<{ success: boolean; error?: string }>;
      /** Composer ⌃G external editor round trip (specs/external-editor.md) */
      editTextInExternalEditor?(params: {
        text: string;
        preferredEditorId?: string | null;
      }): Promise<import("@orvlet/shared").ExternalEditorResult>;
      /** Execute the desktop window level command */
      executeDesktopCommand(command: DesktopCommandId): Promise<void>;
      /** Sync application menu language */
      setApplicationLocale(locale: Locale): Promise<void>;
      /** Read the host system language */
      getSystemLocale?(): Promise<Locale>;
      /** Synchronize the title bar dark */
      setTitleBarTheme(theme: DesktopTitleBarTheme): Promise<void>;
    };
  }
}
