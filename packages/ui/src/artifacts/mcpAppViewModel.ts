/**
 * Pure helpers of the MCP App frame (specs/mcp-apps.md): what the opening tool result sends the
 * app, which declared permissions the header names as not granted, and when a source is a new
 * mount. Kept apart from the view so the frame component stays within its size bound.
 */
import { parseArtifactUrl } from "@orvlet/shared/artifacts";
import type { OrvletMcpAppReadResourceResult } from "@orvlet/shared";
import type { McpAppArtifactTarget } from "./artifactSidePaneTab.js";
import type { McpAppCallToolResult } from "./mcpAppBridge.js";
import { mcpAppInstanceKey } from "./mcpAppInstanceStore.js";
import { describeMcpAppNegotiatedCapabilities } from "./mcpAppHostCapabilities.js";
import type { McpAppNegotiatedPorts } from "./mcpAppNegotiatedHandlers.js";
import type { McpAppStatefulSource } from "./mcpAppNegotiatedPorts.js";

/** The header sentence naming what the app may do, or null for an app with no negotiated ports. */
export function negotiatedCapabilitySentence(negotiated: McpAppNegotiatedPorts | null): string | null {
  if (!negotiated) return null;
  return describeMcpAppNegotiatedCapabilities({
    modelContext: Boolean(negotiated.modelContext),
    instanceState: Boolean(negotiated.instanceState),
    fullscreen: Boolean(negotiated.fullscreen),
    downloadFile: Boolean(negotiated.downloadFile),
    documentPath: negotiated.documentCoedit?.path ?? null,
    documentUndo: Boolean(negotiated.documentCoedit?.undo && negotiated.documentCoedit?.redo),
    documentExport: Boolean(negotiated.documentCoedit?.targetState && negotiated.documentCoedit?.exportCopy),
    sampling: Boolean(negotiated.sampling),
    pageTools: Boolean(negotiated.pageTools),
  });
}

/** Permission names an app declared in `_meta.ui.permissions` (none is granted). */
export function requestedPermissions(meta: OrvletMcpAppReadResourceResult["meta"]): string | null {
  const names = Object.keys(meta.permissions ?? {})
    .filter((name) => /^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name))
    .slice(0, 8);
  return names.length > 0 ? names.join(", ") : null;
}

export function readTheme(): "light" | "dark" {
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function initialToolResult(
  target: Pick<McpAppArtifactTarget, "toolFailed" | "toolResultText" | "structuredContentJson">,
): McpAppCallToolResult | null {
  if (target.toolFailed) return null;
  let structuredContent: unknown;
  if (target.structuredContentJson) {
    try {
      structuredContent = JSON.parse(target.structuredContentJson);
    } catch {
      structuredContent = undefined;
    }
  }
  return {
    content: target.toolResultText ? [{ type: "text", text: target.toolResultText }] : [],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
  };
}

/**
 * One load of an app. Only a new value mounts a new page (and makes the previous mount stale); a new
 * source object for the same load (the tool row's Open app pressed again, services reconnected)
 * updates what the bridge calls in place and keeps the page, its staged context and its state.
 */
export function mcpAppMountKey(source: {
  key: string;
  workspaceKey: string;
  serverName: string;
  resourceUri: string;
  stateful?: McpAppStatefulSource;
}): string {
  return JSON.stringify([
    source.key,
    source.workspaceKey,
    source.serverName,
    source.resourceUri,
    source.stateful ? mcpAppInstanceKey(source.stateful.instance) : null,
  ]);
}

/** The mounted HTML's hash from its artifact URL (the instance's resource revision). */
export function mcpAppMountRevision(url: string): string {
  return parseArtifactUrl(url)?.versionHash ?? url;
}

/** The task's current model picker value, read for an app's sampling (row 1621); null when unset. */
export function taskModelOptionValue(
  options: ReadonlyArray<{ category?: string | null; type?: string; currentValue?: unknown }> | undefined,
): string | null {
  const value = options?.find((option) => option.category === "model" && option.type === "select")?.currentValue;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}
