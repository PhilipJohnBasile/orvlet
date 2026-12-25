// Shared identifier encoding and local-workspace guards for Spotlight content reporting and
// continuation (specs/shortcuts-and-spotlight.md, MAC-07). Pure.
import { ARTIFACT_ID_PATTERN } from "@orvlet/shared/artifact-views";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";
import { isValidSpotlightOpaqueId } from "@orvlet/shared/shortcuts-spotlight";

/** Local Markdown meeting-note filenames eligible for Spotlight indexing and continuation. */
export const MEETING_NOTE_FILENAME_PATTERN = /^\d{4}-\d{2}-\d{2} .+\.md$/iu;

/** Lowercase 64-hex SHA-256 digest used for Spotlight meeting-note identifiers. */
export const MEETING_NOTE_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;

export interface SpotlightWorkspaceCandidate {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  remoteTarget?: unknown;
  workspacePurpose?: string;
  availability?: string;
}

/** Canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`). */
export function canonicalSpotlightWorkspaceKey(target: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

/** True when a workspace identity or key belongs to a remote workspace. */
export function isRemoteSpotlightWorkspaceKey(value: string | null | undefined): boolean {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 && (trimmed.startsWith("remote:") || isRemoteWorkspaceIdentity(trimmed));
}

/** True only for an open, writable local workspace eligible for local Spotlight content. */
export function isLocalSpotlightWorkspace(
  target: SpotlightWorkspaceCandidate,
  options?: { allowNoProject?: boolean },
): boolean {
  if (
    target.remoteSessionId ||
    target.remoteTarget ||
    isRemoteSpotlightWorkspaceKey(target.workspaceIdentity) ||
    isRemoteSpotlightWorkspaceKey(target.workspacePath)
  ) {
    return false;
  }
  if (target.availability === "unavailable-local-directory") return false;
  if (!options?.allowNoProject) {
    if (target.workspacePurpose === "conversation") return false;
    return target.workspacePath.startsWith("/");
  }
  return target.workspacePath.trim().length > 0;
}

/** Formats `<taskId>:<artifactId>` for Spotlight indexing, or null when invalid or oversized. */
export function formatArtifactSpotlightItemId(taskId: string, artifactId: string): string | null {
  if (!isValidSpotlightOpaqueId(taskId) || !ARTIFACT_ID_PATTERN.test(artifactId)) return null;
  const combined = `${taskId}:${artifactId}`;
  return isValidSpotlightOpaqueId(combined) ? combined : null;
}

/** Splits `<taskId>:<artifactId>` on the last colon (artifact IDs contain no colons). */
export function parseArtifactSpotlightItemId(
  id: string,
): { taskId: string; artifactId: string } | null {
  if (!isValidSpotlightOpaqueId(id)) return null;
  const separator = id.lastIndexOf(":");
  if (separator <= 0 || separator === id.length - 1) return null;
  const taskId = id.slice(0, separator);
  const artifactId = id.slice(separator + 1);
  if (!isValidSpotlightOpaqueId(taskId) || !ARTIFACT_ID_PATTERN.test(artifactId)) return null;
  return { taskId, artifactId };
}

/** Deterministic SHA-256 hex digest matching SpotlightContentReporter for local meeting notes. */
export async function computeMeetingNoteSpotlightId(
  workspaceKey: string,
  fileName: string,
): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([workspaceKey, fileName]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
