// Stored MCP App side panels (specs/mcp-apps.md, "Panel retention across a relaunch", row 1621):
// which MCP App panels of a local task were open, kept per window and per workspace-and-task scope
// so a quit and relaunch shows the same panels again. A restored panel never runs its page by
// itself: it comes back as a closed panel whose page starts only when the user presses Reopen app.
// Only the panel's opening facts are stored (the tool result that opened it and its document
// binding); the page's instance state, staged context and page tools are never stored.
import type { WorkspaceSidePaneState } from "@/lib/workspaceSidePane.js";
import type { ArtifactSidePaneTab, McpAppArtifactTarget } from "./artifactSidePaneTab.js";
import { createArtifactSidePaneTab, resolveArtifactWorkspaceKey } from "./openArtifactSidePane.js";

export const MCP_APP_PANEL_STORAGE_PREFIX = "orvlet-mcp-app-panels:v1:";
/** Scopes (workspace and task) kept per window, least recently used first to go. */
export const MAX_STORED_MCP_APP_PANEL_SCOPES = 32;
/** Panels kept per scope (the most recently opened). */
export const MAX_STORED_MCP_APP_PANELS_PER_SCOPE = 4;
/** One stored panel at most, in JSON characters; a larger panel is not stored (never truncated). */
export const MAX_STORED_MCP_APP_PANEL_CHARS = 140_000;
/** All of one window's stored panels together, in JSON characters. */
export const MAX_STORED_MCP_APP_PANEL_TOTAL_CHARS = 1_000_000;

const MAX_ID_CHARS = 512;
const MAX_URI_CHARS = 2_048;
const MAX_STRUCTURED_CONTENT_CHARS = 64 * 1024;

export interface McpAppPanelScope {
  workspaceKey: string | null | undefined;
  ownerTaskId: string | null | undefined;
}

/** What one stored panel holds: enough to rebuild the same tab, nothing the page produced. */
export interface StoredMcpAppPanel {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  openedAt: number;
  target: Omit<McpAppArtifactTarget, "restoredAfterRelaunch">;
}

type PanelStorage = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>;

function defaultStorage(): PanelStorage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

export function mcpAppPanelStorageKey(windowKey: string | null): string {
  return `${MCP_APP_PANEL_STORAGE_PREFIX}${encodeURIComponent(windowKey ?? "main")}`;
}

/** A scope without a workspace or task has no durable identity and is never stored. */
export function mcpAppPanelScopeKey(scope: McpAppPanelScope): string | null {
  const workspaceKey = scope.workspaceKey?.trim();
  const ownerTaskId = scope.ownerTaskId?.trim();
  return workspaceKey && ownerTaskId ? `${workspaceKey}\n${ownerTaskId}` : null;
}

const boundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function sanitizeTarget(raw: unknown): StoredMcpAppPanel["target"] | null {
  // A live external handle must never be restored as a native server of the same name.
  if (!isPlainObject(raw) || raw.kind !== "mcp-app" || raw.externalAppId !== undefined) return null;
  const { sessionId, serverName, toolName, resourceUri, toolCallId } = raw;
  if (
    !boundedString(sessionId, MAX_ID_CHARS) ||
    !boundedString(serverName, MAX_ID_CHARS) ||
    !boundedString(toolName, MAX_ID_CHARS) ||
    !boundedString(toolCallId, MAX_ID_CHARS) ||
    !boundedString(resourceUri, MAX_URI_CHARS) ||
    !resourceUri.startsWith("ui://")
  )
    return null;
  const target: StoredMcpAppPanel["target"] = { kind: "mcp-app", sessionId, serverName, toolName, resourceUri, toolCallId };
  if (raw.toolInput !== undefined) {
    if (!isPlainObject(raw.toolInput)) return null;
    target.toolInput = raw.toolInput;
  }
  if (raw.toolResultText !== undefined) {
    if (typeof raw.toolResultText !== "string") return null;
    target.toolResultText = raw.toolResultText;
  }
  if (raw.structuredContentJson !== undefined) {
    if (typeof raw.structuredContentJson !== "string" || raw.structuredContentJson.length > MAX_STRUCTURED_CONTENT_CHARS)
      return null;
    target.structuredContentJson = raw.structuredContentJson;
  }
  if (raw.toolFailed !== undefined) {
    if (typeof raw.toolFailed !== "boolean") return null;
    target.toolFailed = raw.toolFailed;
  }
  return target;
}

/** Validates one stored panel; anything unusable yields null (that panel is not restored). */
export function sanitizeStoredMcpAppPanel(raw: unknown): StoredMcpAppPanel | null {
  if (!isPlainObject(raw)) return null;
  const { workspacePath, workspaceIdentity, taskId, openedAt } = raw;
  if (!boundedString(workspacePath, 4_096) || !boundedString(taskId, MAX_ID_CHARS)) return null;
  if (workspaceIdentity !== undefined && !boundedString(workspaceIdentity, 4_096)) return null;
  const target = sanitizeTarget(raw.target);
  if (!target || target.sessionId !== taskId) return null;
  const panel: StoredMcpAppPanel = {
    workspacePath,
    ...(typeof workspaceIdentity === "string" ? { workspaceIdentity } : {}),
    taskId,
    openedAt: typeof openedAt === "number" && Number.isFinite(openedAt) ? openedAt : 0,
    target,
  };
  return JSON.stringify(panel).length <= MAX_STORED_MCP_APP_PANEL_CHARS ? panel : null;
}

/**
 * The panels of one scope that a relaunch may restore: the scope's own MCP App tabs of a local
 * workspace. A remote workspace's panels are never stored (its session id is not stable across a
 * reconnect), and another task's or workspace's tabs are never part of this scope.
 */
export function mcpAppPanelsOfScope(state: WorkspaceSidePaneState | null, scope: McpAppPanelScope): StoredMcpAppPanel[] {
  if (!mcpAppPanelScopeKey(scope)) return [];
  const panels: StoredMcpAppPanel[] = [];
  for (const tab of state?.tabs ?? []) {
    if (tab.type !== "artifact") continue;
    const artifact = tab as ArtifactSidePaneTab;
    if (artifact.target.kind !== "mcp-app" || artifact.remoteSessionId) continue;
    // Opened while the call ran (row 1960): the tab never learns the final data, so it is not stored.
    if (artifact.target.toolPending) continue;
    if (artifact.workspaceKey !== scope.workspaceKey || artifact.ownerTaskId !== scope.ownerTaskId) continue;
    const { restoredAfterRelaunch: _restored, ...target } = artifact.target;
    const panel = sanitizeStoredMcpAppPanel({
      workspacePath: artifact.workspacePath,
      ...(artifact.workspaceIdentity ? { workspaceIdentity: artifact.workspaceIdentity } : {}),
      taskId: artifact.taskId,
      openedAt: artifact.openedAt ?? 0,
      target,
    });
    if (panel) panels.push(panel);
  }
  return panels.sort((left, right) => right.openedAt - left.openedAt).slice(0, MAX_STORED_MCP_APP_PANELS_PER_SCOPE);
}

interface StoredRecord {
  version: 1;
  entries: Record<string, { panels: unknown[]; usedAt: number }>;
}

function readRecord(windowKey: string | null, storage: PanelStorage | null): StoredRecord {
  try {
    const raw = storage?.getItem(mcpAppPanelStorageKey(windowKey));
    if (!raw) return { version: 1, entries: {} };
    const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (parsed?.version !== 1 || !isPlainObject(parsed.entries)) return { version: 1, entries: {} };
    const entries: StoredRecord["entries"] = {};
    for (const [key, value] of Object.entries(parsed.entries)) {
      if (!isPlainObject(value) || !Array.isArray(value.panels)) continue;
      const usedAt = value.usedAt;
      entries[key] = { panels: value.panels, usedAt: typeof usedAt === "number" && Number.isFinite(usedAt) ? usedAt : 0 };
    }
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

/** The stored panels of this window and scope (validated; only panels of exactly that scope). */
export function readStoredMcpAppPanels(
  windowKey: string | null,
  scope: McpAppPanelScope,
  storage: PanelStorage | null = defaultStorage(),
): StoredMcpAppPanel[] {
  const scopeKey = mcpAppPanelScopeKey(scope);
  if (!scopeKey) return [];
  const entry = readRecord(windowKey, storage).entries[scopeKey];
  if (!entry) return [];
  return entry.panels
    .map(sanitizeStoredMcpAppPanel)
    .filter(
      (panel): panel is StoredMcpAppPanel =>
        panel !== null &&
        resolveArtifactWorkspaceKey(panel) === scope.workspaceKey &&
        panel.taskId === scope.ownerTaskId,
    )
    .slice(0, MAX_STORED_MCP_APP_PANELS_PER_SCOPE);
}

/**
 * Replaces this window's stored panels of the scope (an empty list removes the entry). Bounded by
 * the scope count and the window's total size, least recently used scopes first to go; other
 * windows' records are separate keys and are never touched. Storage errors keep the live panels.
 */
export function writeStoredMcpAppPanels(
  windowKey: string | null,
  scope: McpAppPanelScope,
  panels: readonly StoredMcpAppPanel[],
  storage: PanelStorage | null = defaultStorage(),
  now: number = Date.now(),
): void {
  const scopeKey = mcpAppPanelScopeKey(scope);
  if (!scopeKey || !storage) return;
  try {
    const record = readRecord(windowKey, storage);
    const previous = record.entries[scopeKey];
    const sanitized = panels
      .map(sanitizeStoredMcpAppPanel)
      .filter((panel): panel is StoredMcpAppPanel => panel !== null)
      .slice(0, MAX_STORED_MCP_APP_PANELS_PER_SCOPE);
    if (sanitized.length === 0) {
      if (!previous) return;
      delete record.entries[scopeKey];
    } else {
      if (previous && JSON.stringify(previous.panels) === JSON.stringify(sanitized)) return;
      const latest = Math.max(...Object.values(record.entries).map((entry) => entry.usedAt), -Infinity);
      record.entries[scopeKey] = { panels: sanitized, usedAt: Math.max(Number.isFinite(now) ? now : Date.now(), latest + 1) };
    }
    const sorted = Object.entries(record.entries).sort(
      (left, right) => right[1].usedAt - left[1].usedAt || left[0].localeCompare(right[0]),
    );
    const kept: typeof sorted = [];
    let total = 0;
    for (const entry of sorted) {
      if (kept.length >= MAX_STORED_MCP_APP_PANEL_SCOPES) break;
      const size = JSON.stringify(entry).length;
      if (total + size > MAX_STORED_MCP_APP_PANEL_TOTAL_CHARS) break;
      kept.push(entry);
      total += size;
    }
    if (kept.length === 0 && storage.removeItem) storage.removeItem(mcpAppPanelStorageKey(windowKey));
    else storage.setItem(mcpAppPanelStorageKey(windowKey), JSON.stringify({ version: 1, entries: Object.fromEntries(kept) }));
  } catch {
    // No writable storage (private window, quota): the live panels keep working in this window.
  }
}

/** Whether the scope's restorable panels differ between two side pane states. */
export function mcpAppPanelsChanged(
  previous: WorkspaceSidePaneState | null,
  next: WorkspaceSidePaneState | null,
  scope: McpAppPanelScope,
): boolean {
  if (previous === next) return false;
  return JSON.stringify(mcpAppPanelsOfScope(previous, scope)) !== JSON.stringify(mcpAppPanelsOfScope(next, scope));
}

/**
 * Adds the stored panels of the scope that are not open yet, each marked `restoredAfterRelaunch`
 * so its page waits for the user. The active tab is left alone; nothing is mounted here.
 */
export function restoreStoredMcpAppPanels(
  current: WorkspaceSidePaneState | null,
  panels: readonly StoredMcpAppPanel[],
): WorkspaceSidePaneState | null {
  if (panels.length === 0) return current;
  const tabs = [...(current?.tabs ?? [])];
  const known = new Set(tabs.map((tab) => tab.id));
  let added = false;
  // Oldest first, so the tab strip keeps the order the panels were opened in.
  for (const panel of [...panels].reverse()) {
    const tab = createArtifactSidePaneTab(
      {
        taskId: panel.taskId,
        workspacePath: panel.workspacePath,
        ...(panel.workspaceIdentity ? { workspaceIdentity: panel.workspaceIdentity } : {}),
        target: { ...panel.target, restoredAfterRelaunch: true },
      },
      () => panel.openedAt,
    );
    if (known.has(tab.id)) continue;
    known.add(tab.id);
    tabs.push(tab);
    added = true;
  }
  if (!added) return current;
  return { ...(current ?? { activeTabId: "" }), tabs };
}
