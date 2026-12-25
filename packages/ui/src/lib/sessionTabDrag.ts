// specs/session-tab-drag-reference.md — payload and composer text for dragging a session tab.
import { formatTaskReference } from "@orvlet/shared/internal-references";

export const SESSION_TAB_DRAG_MIME = "application/x-orvlet-session-tab";

export interface SessionTabDragPayload {
  sessionId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export function serializeSessionTabDragPayload(payload: SessionTabDragPayload): string {
  return JSON.stringify(payload);
}

export function parseSessionTabDragPayload(raw: string | null | undefined): SessionTabDragPayload | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (typeof p.sessionId !== "string" || p.sessionId.trim() === "") return null;
    if (typeof p.title !== "string" || typeof p.workspacePath !== "string") return null;
    const identity = typeof p.workspaceIdentity === "string" ? p.workspaceIdentity : undefined;
    return {
      sessionId: p.sessionId,
      title: p.title,
      workspacePath: p.workspacePath,
      ...(identity ? { workspaceIdentity: identity } : {}),
    };
  } catch {
    return null;
  }
}

export function readSessionTabDragPayload(dataTransfer: Pick<DataTransfer, "getData">): SessionTabDragPayload | null {
  return parseSessionTabDragPayload(dataTransfer.getData(SESSION_TAB_DRAG_MIME));
}

/** Markdown link whose task:// target lets the agent read the session via ReadSessionContext. */
export function buildSessionReferenceMarkdown(payload: SessionTabDragPayload): string {
  const label = (payload.title.trim() || "Session").replace(/[[\]\n\r]/gu, " ");
  return `[${label}](${formatTaskReference(payload.sessionId)})`;
}

/**
 * What a drop of a session into the composer appends, or null when the session belongs to another workspace
 * (a `task://` link opens only a task of the conversation's own workspace, so no reference is made for it).
 * A path alone is not a workspace identity: `workspaceIdentity?.trim() || workspacePath`.
 */
export function sessionReferenceDropText(
  currentMarkdown: string,
  payload: SessionTabDragPayload,
  composerWorkspaceKey: string,
): string | null {
  const payloadKey = payload.workspaceIdentity?.trim() || payload.workspacePath;
  if (payloadKey !== composerWorkspaceKey) return null;
  const separator = currentMarkdown.length > 0 && !/\s$/u.test(currentMarkdown) ? " " : "";
  return `${separator}${buildSessionReferenceMarkdown(payload)} `;
}
