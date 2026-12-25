// A plugin panel, tool-result view or file viewer (specs/plugin-surfaces.md): the plugin's HTML in the
// MCP Apps sandbox with the validated bridge. It can read only the data handed to it and use only the
// host-mediated actions its plugin declared. The plugin id and surface come from the tab, never from
// the page; the capabilities come from the owning Host together with the HTML.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  parseGrantedPluginSurfaceCapabilities,
  pluginSurfaceResourceUri,
  type PluginSurfaceCapability,
} from "@orvlet/shared/plugin-surfaces";
import { McpAppFrame, type McpAppSource } from "@/artifacts/McpAppView.js";
import type { ArtifactSidePaneTab, PluginSurfaceArtifactTarget } from "@/artifacts/artifactSidePaneTab.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { logger } from "@/logger.js";
import { handlePluginSurfaceToolCall, pluginSurfaceActionRefusal, pluginSurfaceHeaderText } from "./pluginSurfaceBridge.js";
import {
  addPluginSurfacesChangedListener,
  decidePluginSurfaceRecheck,
  PLUGIN_SURFACE_FOCUS_RECHECK_MS,
  pluginSurfaceAvailability,
  type PluginSurfacePageState,
} from "./pluginSurfaceLifecycle.js";

export const PLUGIN_SURFACE_REMOTE_TEXT = "Plugin panels and views are not available for tasks on another computer.";

/** Each source is one load of the page; the frame is keyed by it so a new load is a new webview. */
let nextPluginSurfaceLoad = 0;

export function PluginSurfaceView({ tab, target }: { tab: ArtifactSidePaneTab; target: PluginSurfaceArtifactTarget }) {
  // Plugin files and storage belong to the Host that owns the workspace; a remote task gets none.
  if (tab.remoteSessionId) {
    return (
      <p className="p-4 text-ui-base text-foreground-subtle" data-testid="plugin-surface-remote">
        {PLUGIN_SURFACE_REMOTE_TEXT}
      </p>
    );
  }
  return <LocalPluginSurfaceView tab={tab} target={target} />;
}

function LocalPluginSurfaceView({ tab, target }: { tab: ArtifactSidePaneTab; target: PluginSurfaceArtifactTarget }) {
  const service = useOptionalBaseWorkspaceServices()?.pluginManagementService ?? null;
  // What the Host granted with the HTML of the current load (null while it loads).
  const [capabilities, setCapabilities] = useState<PluginSurfaceCapability[] | null>(null);
  // Set when a re-check found the surface unavailable: the page is closed and this text is shown.
  const [closedMessage, setClosedMessage] = useState<string | null>(null);
  const [generation, setGeneration] = useState(0);
  const page = useRef<PluginSurfacePageState>({ state: "loading" });
  // The page's container, and whether keyboard focus was inside the page when a re-check closed it.
  const frameContainer = useRef<HTMLDivElement | null>(null);
  const closedMessageElement = useRef<HTMLParagraphElement | null>(null);
  const focusClosedMessage = useRef(false);

  // Reopening the tab (a new target) loads the page again.
  useEffect(() => {
    setClosedMessage(null);
  }, [target]);

  const source = useMemo<McpAppSource>(() => {
    const workspace = {
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    };
    const resourceUri = pluginSurfaceResourceUri(target.pluginId, target.surfaceKind, target.surfaceId);
    // Nothing is granted before the Host answered (fail closed).
    let granted: PluginSurfaceCapability[] = [];
    nextPluginSurfaceLoad += 1;
    return {
      key: `${tab.id}:${target.toolCallId ?? ""}:${generation}:${nextPluginSurfaceLoad}`,
      workspaceKey: tab.workspaceKey,
      serverName: `plugin:${target.pluginId}`,
      toolName: target.surfaceId,
      resourceUri,
      readResource: async (uri) => {
        if (uri !== resourceUri) throw new Error("A plugin view can only load its own page.");
        if (!service?.readPluginSurface) throw new Error("Plugin panels are not available in this window.");
        try {
          const result = await service.readPluginSurface({
            ...workspace,
            pluginId: target.pluginId,
            kind: target.surfaceKind,
            id: target.surfaceId,
          });
          granted = parseGrantedPluginSurfaceCapabilities(result.capabilities);
          page.current = { state: "running", capabilities: granted };
          setCapabilities(granted);
          return { uri: resourceUri, mimeType: "text/html;profile=mcp-app" as const, html: result.html, meta: {} };
        } catch (error) {
          if (page.current.state === "loading") page.current = { state: "stopped" };
          throw error;
        }
      },
      refuseAction: (action, toolName) => pluginSurfaceActionRefusal(granted, action, toolName),
      callTool: (name, args) =>
        handlePluginSurfaceToolCall(
          name,
          args,
          async (request) => {
            if (!service?.pluginStorage) throw new Error("Plugin storage is not available in this window.");
            return service.pluginStorage({
              ...workspace,
              pluginId: target.pluginId,
              surface: { kind: target.surfaceKind, id: target.surfaceId },
              request,
            });
          },
          // The plugin database ("Plugin database"): the Host runs the statement for this tab's
          // own plugin and surface; the page never names either.
          async (request) => {
            if (!service?.pluginDatabase) throw new Error("Plugin databases are not available in this window.");
            return service.pluginDatabase({
              ...workspace,
              pluginId: target.pluginId,
              surface: { kind: target.surfaceKind, id: target.surfaceId },
              request,
            });
          },
        ),
      describeOpenLink: (url) => ({
        title: "Open link from a plugin?",
        description: `The plugin ${target.pluginName} wants to open ${url} in your browser.`,
      }),
      // Only a draft: the new task's composer gets the text; the user reviews and sends it.
      startTaskDraft: (text) => requestStartSuggestedTask({ ...workspace, prompt: text, submit: false }),
      toolData: {
        input: target.toolInput ?? {},
        result:
          (target.surfaceKind === "view" || target.surfaceKind === "viewer") && !target.toolFailed
            ? { content: target.toolResultText ? [{ type: "text", text: target.toolResultText }] : [] }
            : null,
        ...(target.surfaceKind === "panel" ? { standalone: true } : {}),
        ...(target.toolFailed ? { cancelledReason: "The tool call failed" } : {}),
      },
    };
  }, [generation, service, tab.id, tab.workspaceIdentity, tab.workspaceKey, tab.workspacePath, target]);

  // A new load starts without a grant.
  useEffect(() => {
    page.current = { state: "loading" };
    setCapabilities(null);
  }, [source]);

  // After a plugin change in this window, and on window focus, ask the Host whether the surface is
  // still offered (specs/plugin-surfaces.md, "Lifecycle").
  useEffect(() => {
    const list = service?.listPluginSurfaces?.bind(service);
    if (!list) return;
    const workspace = {
      workspacePath: tab.workspacePath,
      ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    };
    let active = true;
    let lastFocusCheck = Date.now();
    const recheck = () => {
      void list(workspace).then(
        ({ surfaces }) => {
          if (!active) return;
          const action = decidePluginSurfaceRecheck(pluginSurfaceAvailability(surfaces, target), page.current);
          if (action.kind === "close") {
            page.current = { state: "stopped" };
            const active = document.activeElement;
            focusClosedMessage.current = Boolean(active && frameContainer.current?.contains(active));
            setClosedMessage(action.message);
          } else if (action.kind === "reload") {
            setClosedMessage(null);
            setGeneration((value) => value + 1);
          }
        },
        (error: unknown) => {
          // A failed listing leaves the page as it is; the Host still checks every storage operation.
          logger.warn("[plugin-surfaces] re-check failed", error);
        },
      );
    };
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusCheck < PLUGIN_SURFACE_FOCUS_RECHECK_MS) return;
      lastFocusCheck = now;
      recheck();
    };
    const removeChangedListener = addPluginSurfacesChangedListener(recheck);
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      removeChangedListener();
      window.removeEventListener("focus", onFocus);
    };
  }, [service, tab.workspaceIdentity, tab.workspacePath, target]);

  // A page closed while it had keyboard focus hands focus to the message that replaces it, so the
  // next key is not lost on a removed webview (specs/plugin-surfaces.md, "Lifecycle").
  useLayoutEffect(() => {
    if (closedMessage === null || !focusClosedMessage.current) return;
    focusClosedMessage.current = false;
    closedMessageElement.current?.focus({ preventScroll: true });
  }, [closedMessage]);

  if (closedMessage !== null) {
    return (
      <p
        ref={closedMessageElement}
        tabIndex={-1}
        className="p-4 text-ui-base text-foreground-subtle outline-none"
        data-testid="plugin-surface-unavailable"
      >
        {closedMessage}
      </p>
    );
  }
  return (
    <div ref={frameContainer} className="contents">
      <McpAppFrame
        key={source.key}
        source={source}
        label={`${target.title} · from the plugin ${target.pluginName}`}
        approvalText={pluginSurfaceHeaderText(target.surfaceKind, capabilities)}
      />
    </div>
  );
}
