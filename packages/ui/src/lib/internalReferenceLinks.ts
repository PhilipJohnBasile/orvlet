/**
 * Clickable internal references in the transcript (specs/internal-references.md). Pure: decides
 * what a `task://` or `knowledge://` link opens for the conversation's own workspace; `file://` is
 * handled by the existing workspace file links.
 */
import { isRemoteWorkspaceIdentity, parseInternalReference } from "@orvlet/shared";
import { parseTerminalLink } from "./terminalLink.js";

export type InternalReferenceLinkTarget =
  | { kind: "task"; sessionId: string; workspacePath: string; workspaceIdentity?: string }
  /** A terminal tab of this window (row 2839); the id is the one UserTerminalRead reports. */
  | { kind: "terminal"; terminalId: string }
  | { kind: "knowledgeDocument"; path: string; collection: string };

export function resolveInternalReferenceLink(
  href: string,
  scope: { workspacePath?: string; workspaceIdentity?: string; workspaceRemoteSessionId?: string },
): InternalReferenceLinkTarget | null {
  const terminalId = parseTerminalLink(href);
  if (terminalId) return { kind: "terminal", terminalId };
  const parsed = parseInternalReference(href);
  if (!parsed.ok) return null;
  const reference = parsed.reference;
  if (reference.kind === "task") {
    // A task link opens a task of this conversation's own project, never another workspace.
    if (!scope.workspacePath) return null;
    return {
      kind: "task",
      sessionId: reference.sessionId,
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    };
  }
  if (reference.kind === "knowledge") {
    // Knowledge collections are files on this Mac; a remote conversation has none.
    const identity = scope.workspaceIdentity?.trim();
    if (scope.workspaceRemoteSessionId || (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))) {
      return null;
    }
    return { kind: "knowledgeDocument", path: reference.documentPath, collection: reference.collection };
  }
  return null;
}

const HASH_PREFIX = "#orvlet-ref-";

/**
 * The Markdown sanitizer drops unknown schemes, so `task://` and `knowledge://` hrefs are carried
 * through it as a same-page fragment and decoded again by the link renderer.
 */
export function encodeInternalReferenceHref(href: string): string | null {
  const trimmed = href.trim().toLowerCase();
  if (!trimmed.startsWith("task://") && !trimmed.startsWith("knowledge://") && !trimmed.startsWith("terminal://")) return null;
  return `${HASH_PREFIX}${encodeURIComponent(href.trim())}`;
}

export function decodeInternalReferenceHref(href: string): string {
  if (!href.startsWith(HASH_PREFIX)) return href;
  try {
    return decodeURIComponent(href.slice(HASH_PREFIX.length));
  } catch {
    return href;
  }
}
