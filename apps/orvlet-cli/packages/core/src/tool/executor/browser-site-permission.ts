// Per-task browser site approvals in the permission flow (specs/browser-use.md, "Per-site
// approval scope"). The grant origin is always the one the core computed for the request.

import {
  traceContextToLogContext,
  type PermissionBrokerResult,
  type TraceContext,
} from "@orvlet/contracts";
import { getBrowserSiteActivity } from "../../permission/browser-site-activity.js";
import { browserLocalFilesOfCell, NODE_REPL_JS_TOOL_NAME, readNodeReplCellCode } from "../../permission/browser-site-cell.js";
import { resolve, sep } from "node:path";
import { resolveRealPath } from "../multi-file-change.js";
import {
  BROWSER_SITE_GRANT_RULE_ID,
  type PermissionContext,
  type PermissionDecisionResult,
} from "../../permission/service.js";
import { browseNeedsNoApproval, isLocalDevHost } from "@orvlet/shared/browser-agent-permissions";
import { loadBrowserAgentPermissions, saveBrowserSiteAlwaysAllow } from "../browser-agent-permissions.js";
import type { ExecutableToolCall } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

/** Adds the task's last known browser tab origin to the permission context of a js cell. */
export function browserTabOriginContext(
  deps: ToolExecutorDeps,
  toolName: string,
): Pick<PermissionContext, "browserTabOrigin"> {
  if (toolName !== NODE_REPL_JS_TOOL_NAME) return {};
  // A browser subagent works in its parent task's tabs: use the parent's last known origin.
  const activity = getBrowserSiteActivity();
  const origin = activity.lastTabOrigin(activity.browserOwnerSession(String(deps.sessionId)));
  return origin ? { browserTabOrigin: origin } : {};
}

/**
 * Browse "Always allow" sites of Settings > Browser (row 1806): the permission context's matcher for
 * the origins the user allowed. A file that cannot be read allows nothing.
 */
export async function browserAlwaysAllowedContext(
  toolName: string,
): Promise<Pick<PermissionContext, "browserSiteAlwaysAllowed">> {
  if (toolName !== NODE_REPL_JS_TOOL_NAME) return {};
  const loaded = await loadBrowserAgentPermissions();
  // A file that cannot be read allows nothing but local development servers, which need no approval.
  const permissions = loaded.error ? undefined : loaded.permissions;
  return {
    browserSiteAlwaysAllowed: (origin) => {
      try {
        const host = new URL(origin).hostname;
        return permissions ? browseNeedsNoApproval(permissions, host) : isLocalDevHost(host);
      } catch {
        return false;
      }
    },
  };
}

/**
 * A browser-only cell that opens only files of this project (row 1771): the real path of every
 * `file:` URL it names lies inside the workspace root (symbolic links are followed), so it needs no
 * approval. Anything else, including a file outside the project, keeps the normal approval.
 */
export async function browserProjectFilesContext(
  deps: ToolExecutorDeps,
  toolName: string,
  input: unknown,
): Promise<Pick<PermissionContext, "browserProjectFilesOnly">> {
  if (toolName !== NODE_REPL_JS_TOOL_NAME) return {};
  const code = readNodeReplCellCode(input);
  const files = code ? browserLocalFilesOfCell(code) : undefined;
  const root = deps.getWorkspaceRoot();
  if (!files || !root) return {};
  const real = async (path: string) =>
    deps.fileSystemPort ? await resolveRealPath(deps.fileSystemPort, resolve(path)).catch(() => resolve(path)) : resolve(path);
  const realRoot = await real(root);
  for (const file of files) {
    const target = await real(file);
    if (target !== realRoot && !target.startsWith(realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`)) return {};
  }
  return { browserProjectFilesOnly: true };
}

export function grantedOrigin(decision: PermissionDecisionResult): string | undefined {
  return decision.ruleId === BROWSER_SITE_GRANT_RULE_ID ? decision.browserSiteOrigin : undefined;
}

/**
 * Records an explicit "Allow browser steps on <host> in this task" choice. The offered origin is
 * computed server side (PermissionService) and never taken from the client answer; the grant is
 * honored only when it names exactly that origin. Then updates the runtime marker.
 */
export async function applyGrant(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  resolved: PermissionBrokerResult,
  site: { offered: string | undefined; requestId: string; traceContext: TraceContext },
): Promise<void> {
  const { offered: offeredOrigin, requestId, traceContext } = site;
  const alwaysAllow =
    resolved.browserSiteAlwaysAllow !== undefined &&
    offeredOrigin !== undefined &&
    resolved.browserSiteAlwaysAllow.origin === offeredOrigin
      ? offeredOrigin
      : undefined;
  if (alwaysAllow) {
    // Saved per site (and its subdomains) where Settings > Browser can revoke it; this task also gets the grant.
    await saveBrowserSiteAlwaysAllow(new URL(alwaysAllow).hostname).catch((error: unknown) => {
      deps.logger?.warn("Browser site Always allow could not be saved", {
        ...traceContextToLogContext(traceContext),
        event: "tool.permission.browser_site_always.save_failed",
        module: "core.tool.executor",
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  const granted =
    ((resolved.sessionBrowserSiteGrant !== undefined &&
      offeredOrigin !== undefined &&
      resolved.sessionBrowserSiteGrant.origin === offeredOrigin) ||
      alwaysAllow !== undefined) &&
    offeredOrigin !== undefined &&
    deps.permissionService.grantBrowserSite(offeredOrigin)
      ? offeredOrigin
      : undefined;
  if (granted) {
    deps.logger?.info("Browser site permission granted", {
      ...traceContextToLogContext(traceContext),
      event: "tool.permission.browser_site_grant.applied",
      module: "core.tool.executor",
      requestId,
      status: "completed",
      toolCallId: toolCall.id,
      toolName: toolCall.name,
    });
  }
  updateMarker(deps, toolCall.name, granted);
}

/**
 * Runtime defense in depth for per-site approvals: while the task's current node_repl `js` call
 * was allowed by a site grant, the node_repl browser broker restricts its browser commands to
 * that origin. Any other allowed `js` call replaces the marker.
 */
export function updateMarker(
  deps: ToolExecutorDeps,
  toolName: string,
  siteGrantOrigin: string | undefined,
): void {
  if (toolName !== NODE_REPL_JS_TOOL_NAME) return;
  const activity = getBrowserSiteActivity();
  const sessionId = String(deps.sessionId);
  activity.recordProjectFolder(sessionId, deps.getWorkspaceRoot?.());
  if (siteGrantOrigin) activity.beginGrantedCall(sessionId, siteGrantOrigin);
  else activity.clearGrantedCall(sessionId);
}
