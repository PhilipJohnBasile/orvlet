import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { MCP_APP_BRIDGE_CHANNEL } from "@orvlet/shared/artifacts";
import type { VisualReplyTheme } from "@orvlet/shared/visual-replies";
import type { OrvletMcpAppReadResourceResult } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { ARTIFACT_WEBVIEW_PARTITION } from "./artifactWebview.js";
import {
  McpAppBridgeHost,
  type McpAppCallToolResult,
  type McpAppFullscreenExitReason,
  type McpAppHostAction,
  type McpAppNegotiatedPorts,
  type McpAppOpenImageRequest,
} from "./mcpAppBridge.js";
import { McpAppDocumentBar, McpAppFrameHeader, McpAppFrameNotices, McpAppSuggestionBar } from "./McpAppFrameChrome.js";
import {
  EMPTY_MCP_APP_BLOCKED_ORIGINS,
  recordMcpAppSandboxRefusal,
  type McpAppBlockedOrigins,
} from "./mcpAppHostCapabilities.js";
import { mcpAppLiveLayer } from "./mcpAppLiveInstances.js";
import { useMcpAppLiveBindings } from "./useMcpAppLiveBindings.js";
import { mcpAppInstanceStore } from "./mcpAppInstanceStore.js";
import { negotiatedCapabilitySentence, mcpAppMountKey, mcpAppMountRevision, readTheme, requestedPermissions } from "./mcpAppViewModel.js";
import { createMcpAppNegotiatedPorts, createMcpAppPromptAsker, type McpAppPageToolsSource, type McpAppStatefulSource } from "./mcpAppNegotiatedPorts.js";
import { useMcpAppPageToolInvokes } from "./mcpAppPageToolAgentSource.js";
import { ensureMcpAppServerRevocationWatcher } from "./mcpAppRevocation.js";
import { useMcpAppDocumentSteps } from "./useMcpAppDocumentSteps.js";
import { useMcpAppFullscreenLayer } from "./useMcpAppFullscreenLayer.js";

export type { McpAppOpenImageRequest } from "./mcpAppBridge.js";
export type { McpAppStatefulSource } from "./mcpAppNegotiatedPorts.js";

type LoadState =
  | { status: "loading" }
  | { status: "ready"; url: string; mountId: string | null; generation: number }
  | { status: "error"; message: string };

/** One mount of the app page: its bridge and the webview it talks through. */
interface McpAppConnection {
  mountId: string | null;
  bridge: McpAppBridgeHost;
  negotiated: McpAppNegotiatedPorts | null;
  /** The page-tools source of this mount's task, when the agent offers the seam (row 1621). */
  pageTools: McpAppPageToolsSource | null;
  /** The webview of this mount while it is in the document. */
  target: { element: ElectronWebviewTag | null };
}

const MAX_NOTICES = 5;
/** App prompts never replace or answer another open Orvlet prompt (row 1538). */
const askMcpAppPrompt = createMcpAppPromptAsker(useConfirmDialogStore);

/**
 * Where an app's resource and tool calls go: the task's live session (apps in chat) or the
 * workspace's MCP status process (the Apps page). The sandbox and the bridge are the same.
 */
export interface McpAppSource {
  key: string;
  /** The live instance this view is (the side-pane tab id); only task apps have one (row 1961). */
  liveKey?: string;
  workspaceKey: string;
  /** Separates a connected external agent's document from native apps with the same server name. */
  externalAppId?: string;
  serverName: string;
  toolName: string;
  resourceUri: string;
  readResource(uri: string): Promise<OrvletMcpAppReadResourceResult>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpAppCallToolResult>;
  toolData: { input: Record<string, unknown>; result: McpAppCallToolResult | null; cancelledReason?: string; standalone?: boolean; pending?: boolean };
  /**
   * Plugin surfaces: refuses the actions the page did not declare (specs/plugin-surfaces.md); a
   * tool call is asked again with its tool name.
   */
  refuseAction?(action: McpAppHostAction, toolName?: string): string | null;
  /** The confirmation shown before a link opens; MCP Apps name their server. */
  handleOpenLink?(url: string): boolean;
  describeOpenLink?(url: string): { title: string; description: string };
  /**
   * Plugin surfaces: opens a new task draft with a suggested message (never sent by itself).
   * Returns false when no task could be opened.
   */
  startTaskDraft?(text: string): boolean;
  /**
   * MCP Apps in a task or on the Apps page (row 1538): the instance identity and the negotiated
   * capabilities. Plugin surfaces leave it out and keep their declared actions only.
   */
  stateful?: McpAppStatefulSource;
  /**
   * Whether the app's tool calls may ask for approval in the task, which a full-screen app would
   * hide; full screen then ends before each call. Absent: they never ask outside a dialog.
   */
  toolCallMayAsk?(): boolean;
}

/** An MCP App in the artifact sandbox with the validated bridge (specs/mcp-apps.md). */
export function McpAppFrame({
  source,
  approvalText,
  label,
  hideHeader = false,
  onSizeChanged,
  onOpenImage,
  hostTheme,
  webviewClassName,
}: {
  source: McpAppSource;
  approvalText: string;
  /** Header text; MCP Apps name their server. */
  label?: string;
  /** Omit the boxed MCP App chrome header (used by inline visual replies). */
  hideHeader?: boolean;
  /** Called when the guest reports a new content size via `ui/notifications/size-changed`. */
  onSizeChanged?: (size: { width?: number; height?: number }) => void;
  /** Called when a visual reply guest clicks an in-page image to open the host lightbox. */
  onOpenImage?: (request: McpAppOpenImageRequest) => void;
  /** Live theme CSS variables pushed into the guest via `ui/notifications/host-context-changed`. */
  hostTheme?: VisualReplyTheme;
  /** Override class on the `<webview>` element (defaults to `bg-white`). */
  webviewClassName?: string;
}) {
  const platform = usePlatform();
  const confirmLink = useConfirmDialog();
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [cspNote, setCspNote] = useState<string | null>(null);
  const [permissionsNote, setPermissionsNote] = useState<string | null>(null);
  const [displayMode, setDisplayMode] = useState<"inline" | "fullscreen">("inline");
  const [notices, setNotices] = useState<readonly string[]>([]);
  const [blocked, setBlocked] = useState<McpAppBlockedOrigins>(EMPTY_MCP_APP_BLOCKED_ORIGINS);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const generationRef = useRef(0);
  // What the bridge calls is always the latest source; only `mountKey` decides a new mount.
  const latest = useRef({ source, platform, confirmLink, onSizeChanged, onOpenImage, hostTheme });
  useLayoutEffect(() => {
    latest.current = { source, platform, confirmLink, onSizeChanged, onOpenImage, hostTheme };
  });
  const mountKey = mcpAppMountKey(source);

  const addNotice = useCallback((message: string) => {
    setNotices((current) => [...current.filter((item) => item !== message), message].slice(-MAX_NOTICES));
  }, []);

  const { busy: documentStepBusy, runStep: runDocumentStep } = useMcpAppDocumentSteps({
    getDocument: () => latest.current.source.stateful?.document,
    notice: addNotice,
  });

  useEffect(() => {
    ensureMcpAppServerRevocationWatcher();
  }, []);

  useEffect(() => {
    let cancelled = false;
    let attachedMountId: string | null = null;
    const current = latest.current.source;
    const artifacts = platform.artifacts;
    setState({ status: "loading" });
    setDisplayMode("inline");
    if (current.liveKey) mcpAppLiveLayer.setPip(current.liveKey, false);
    setNotices([]);
    setBlocked(EMPTY_MCP_APP_BLOCKED_ORIGINS);
    void (async () => {
      try {
        if (!artifacts) throw new Error("MCP Apps are not available in this window");
        const resource = await current.readResource(current.resourceUri);
        if (cancelled) return;
        const declared = [
          ...(resource.meta.csp?.connectDomains ?? []),
          ...(resource.meta.csp?.resourceDomains ?? []),
        ];
        setCspNote(declared.length > 0 ? declared.join(", ") : null);
        setPermissionsNote(current.stateful || current.externalAppId ? requestedPermissions(resource.meta) : null);
        const mounted = await artifacts.mountMcpApp({
          workspaceKey: current.workspaceKey,
          serverName: current.externalAppId ? `${current.externalAppId}:${current.serverName}` : current.serverName,
          resourceUri: current.resourceUri,
          html: resource.html,
        });
        if (cancelled) return;
        // The instance's revision is the mounted HTML's hash; a new mount makes the previous stale.
        if (current.stateful) {
          const revision = mcpAppMountRevision(mounted.url);
          attachedMountId = mcpAppInstanceStore.attach(current.stateful.instance, revision);
        }
        generationRef.current += 1;
        setState({ status: "ready", url: mounted.url, mountId: attachedMountId, generation: generationRef.current });
      } catch (error) {
        if (!cancelled) {
          setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
        }
      }
    })();
    return () => {
      cancelled = true;
      if (attachedMountId) mcpAppInstanceStore.detach(attachedMountId);
    };
  }, [platform.artifacts, mountKey]);

  // One bridge per mount (and per webview element, keyed by the same generation): a page is never
  // left running against a bridge it did not initialize.
  const connection = useMemo<McpAppConnection | null>(() => {
    if (state.status !== "ready") return null;
    const current = latest.current.source;
    const target: McpAppConnection["target"] = { element: null };
    const negotiated =
      current.stateful && state.mountId
        ? createMcpAppNegotiatedPorts({
            stateful: current.stateful,
            mountId: state.mountId,
            serverName: current.serverName,
            confirm: askMcpAppPrompt,
            ...(latest.current.platform.saveFileGuarded
              ? { saveFileGuarded: (payload, isCurrent) => latest.current.platform.saveFileGuarded!(payload, isCurrent) }
              : {}),
            applyDisplayMode: setDisplayMode,
            ...(current.liveKey ? { applyPip: (mode: "inline" | "pip") => mcpAppLiveLayer.setPip(current.liveKey!, mode === "pip") } : {}),
            notice: addNotice,
          })
        : null;
    const bridge = new McpAppBridgeHost(
      {
        serverName: current.serverName,
        toolName: current.toolName,
        hostVersion: "1",
        theme: readTheme(),
        // Same server is structural (every call names this server); the agent checks visibility.
        isAppCallableTool: (name) => /^[A-Za-z0-9_.:-]{1,256}$/.test(name),
        callTool: (name, args) => latest.current.source.callTool(name, args),
        readResource: async (uri) => {
          const resource = await latest.current.source.readResource(uri);
          return { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: resource.html }] };
        },
        handleOpenLink: (url) => latest.current.source.handleOpenLink?.(url) ?? false,
        confirmOpenLink: (url) =>
          latest.current.confirmLink({
            ...(latest.current.source.describeOpenLink?.(url) ?? {
              title: "Open link from MCP App?",
              description: `${latest.current.source.serverName} wants to open ${url} in your browser.`,
            }),
            confirmLabel: "Open link",
          }),
        openLink: (url) => latest.current.platform.openExternal(url),
        suggestMessage: (text) => setSuggestion(text),
        onSizeChanged: (size) => latest.current.onSizeChanged?.(size),
        onOpenImage: (request) => latest.current.onOpenImage?.(request),
        log: (level, data) =>
          logger.info("[mcp-app] app log", { level, server: current.serverName, size: JSON.stringify(data ?? null).length }),
        ...(current.refuseAction
          ? {
              refuseAction: (action: McpAppHostAction, toolName?: string) =>
                latest.current.source.refuseAction?.(action, toolName) ?? null,
            }
          : {}),
        ...(negotiated ? { negotiated } : {}),
        toolCallMayAsk: () => latest.current.source.toolCallMayAsk?.() ?? false,
        post: (message) => {
          try {
            (target.element as unknown as { send?: (channel: string, json: string) => void } | null)?.send?.(
              MCP_APP_BRIDGE_CHANNEL,
              JSON.stringify(message),
            );
          } catch (error) {
            logger.warn("[mcp-app] could not deliver a message", { error: String(error) });
          }
        },
      },
      current.toolData,
    );
    return { mountId: state.mountId, bridge, negotiated, pageTools: negotiated ? (current.stateful?.pageTools ?? null) : null, target };
  }, [addNotice, state]);

  useMcpAppPageToolInvokes(connection);

  useMcpAppLiveBindings(connection, source.stateful?.instance.toolCallId ?? null, source.liveKey);

  // Attaches the bridge to its webview. The cleanup runs while the webview is still in the
  // document (before React removes it, on close and on a new mount alike), so
  // `ui/resource-teardown` reaches the page it was meant for.
  const attachWebview = useCallback(
    (element: HTMLElement | null) => {
      if (!element || !connection) return;
      const webview = element as unknown as ElectronWebviewTag;
      connection.target.element = webview;
      const onMessage = (event: Event) => {
        const ipc = event as ElectronWebviewIpcMessageEvent;
        if (ipc.channel !== MCP_APP_BRIDGE_CHANNEL) return;
        void connection.bridge.receive(ipc.args[0]);
      };
      // Sandbox refusals the guest console reports at error level are shown as blocked.
      const onConsole = (event: Event) => {
        const { level, message } = event as unknown as { level?: unknown; message?: unknown };
        setBlocked((current) => recordMcpAppSandboxRefusal(current, { level, message }));
      };
      const onDomReady = () => {
        const theme = latest.current.hostTheme;
        if (theme) {
          connection.bridge.notifyHostContextChanged({
            theme: theme.appearance,
            styles: { variables: theme.variables },
          });
        }
      };
      webview.addEventListener("ipc-message", onMessage);
      element.addEventListener("dom-ready", onDomReady);
      // The guest console event is not in the webview typings (ArtifactConsole listens the same way).
      if (connection.negotiated) element.addEventListener("console-message", onConsole);
      return () => {
        webview.removeEventListener("ipc-message", onMessage);
        element.removeEventListener("dom-ready", onDomReady);
        element.removeEventListener("console-message", onConsole);
        const revoked = connection.mountId ? mcpAppInstanceStore.revocationReason(connection.mountId) : null;
        connection.bridge.teardown(revoked ?? "The app was closed");
        if (connection.target.element === webview) connection.target.element = null;
      };
    },
    [connection],
  );

  useEffect(() => {
    if (!connection || !hostTheme) return;
    connection.bridge.notifyHostContextChanged({
      theme: hostTheme.appearance,
      styles: { variables: hostTheme.variables },
    });
  }, [connection, hostTheme]);

  const exitFullscreen = useCallback(
    (reason: McpAppFullscreenExitReason) => connection?.bridge.exitFullscreen(reason),
    [connection],
  );
  useMcpAppFullscreenLayer(rootRef, displayMode, exitFullscreen);

  // A revoked mount (server disabled or disconnected, task deleted) closes the page and says why.
  const mountId = connection?.mountId ?? null;
  const revokedReason = useSyncExternalStore(
    mcpAppInstanceStore.subscribe,
    () => (mountId ? mcpAppInstanceStore.revocationReason(mountId) : null),
    () => null,
  );
  useEffect(() => {
    if (revokedReason) setDisplayMode("inline");
  }, [revokedReason]);

  const negotiated = connection?.negotiated ?? null;
  const capabilitySentence = negotiatedCapabilitySentence(negotiated);
  const documentBarPath =
    source.stateful?.document?.undo && source.stateful.document.redo ? source.stateful.document.relativePath : null;
  const fullscreen = displayMode === "fullscreen" && !revokedReason;

  return (
    <div
      ref={rootRef}
      className={cn(
        "flex min-h-0 flex-col [app-region:no-drag]",
        fullscreen
          ? "fixed inset-0 z-50 m-0 h-full max-h-none w-full max-w-none overflow-hidden border-0 bg-background p-0 text-foreground"
          : "h-full",
      )}
      data-testid="mcp-app-view"
      data-display-mode={fullscreen ? "fullscreen" : "inline"}
    >
      {!hideHeader || fullscreen ? (
        <McpAppFrameHeader
          label={label ?? `App from MCP server ${source.serverName}`}
          resourceUri={source.resourceUri}
          approvalText={approvalText}
          capabilitySentence={capabilitySentence}
          cspNote={cspNote}
          permissionsNote={permissionsNote}
          blocked={blocked}
          fullscreen={fullscreen}
          onExitFullscreen={() => exitFullscreen("user")}
        />
      ) : null}
      {documentBarPath && !revokedReason ? (
        <McpAppDocumentBar
          path={documentBarPath}
          busy={documentStepBusy}
          onUndo={() => runDocumentStep("undo")}
          onRedo={() => runDocumentStep("redo")}
        />
      ) : null}
      <McpAppFrameNotices notices={notices} onDismiss={() => setNotices([])} />
      <McpAppSuggestionBar
        suggestion={suggestion}
        {...(source.startTaskDraft ? { startTaskDraft: (text: string) => source.startTaskDraft?.(text) ?? false } : {})}
        onDismiss={() => setSuggestion(null)}
      />
      <div className="relative min-h-0 flex-1">
        {state.status === "loading" ? <p className="p-4 text-ui-sm text-muted-foreground">Loading app…</p> : null}
        {state.status === "error" ? (
          <p className="p-4 text-ui-sm text-destructive" data-testid="mcp-app-error">
            {state.message}
          </p>
        ) : null}
        {revokedReason ? (
          <p className="p-4 text-ui-sm text-muted-foreground" data-testid="mcp-app-revoked">
            This app was closed: {revokedReason}. Its shared context and saved state were discarded. Open it again
            from its tool result when the server is available.
          </p>
        ) : null}
        {state.status === "ready" && !revokedReason ? (
          <webview
            key={state.generation}
            ref={attachWebview}
            src={state.url}
            partition={ARTIFACT_WEBVIEW_PARTITION}
            className={cn("h-full w-full", webviewClassName ?? "bg-white")}
            data-testid="mcp-app-webview"
          />
        ) : null}
      </div>
    </div>
  );
}
