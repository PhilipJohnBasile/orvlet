/**
 * Temporary signed-out browser sessions (specs/browser-use.md, "Temporary signed-out sessions").
 *
 * A temporary session is an Electron partition without the `persist:` prefix, so Chromium keeps
 * its cookies, caches, service workers and other web storage in memory only. Main allocates the
 * names; the renderer only shows them and asks Main to end a session it opened.
 */

/** Prefix of every temporary (nonpersistent) embedded browser partition. */
export const TEMPORARY_BROWSER_PARTITION_PREFIX = "orvlet-browser-temporary-";

const TEMPORARY_PARTITION_PATTERN =
  /^orvlet-browser-temporary-(?:user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|task-[a-z0-9_-]{1,100})$/u;

/** A well-formed temporary partition name: a user session (`user-<uuid>`) or a task session (`task-<id>`). */
export function isTemporaryBrowserPartition(partition: unknown): partition is string {
  return typeof partition === "string" && TEMPORARY_PARTITION_PATTERN.test(partition);
}

/** The kind of a temporary partition: a window's own session or a task-shared one. */
export function temporaryBrowserPartitionKind(partition: unknown): "window" | "task" | null {
  if (!isTemporaryBrowserPartition(partition)) return null;
  return partition.startsWith(`${TEMPORARY_BROWSER_PARTITION_PREFIX}user-`) ? "window" : "task";
}

export interface BrowserTemporarySessionOpenRequest {
  /** `workspaceIdentity?.trim() || workspacePath` of the window's current workspace. */
  workspaceKey: string;
  remoteSessionId?: string;
  /** The task whose side pane opens the session; absent for a draft. */
  sessionId?: string;
}

export interface BrowserTemporarySessionOpenResult {
  /** The nonpersistent partition the new tab must use; it never falls back to another profile. */
  partition: string;
  temporarySessionId: string;
  /** A task session is shared with the task's agent tabs; a window session belongs to its window. */
  kind: "window" | "task";
  /** A task session is reused while it lives, so its tabs share one signed-out profile. */
  reused: boolean;
}

export interface BrowserTemporarySessionEndRequest {
  partition: string;
}

export interface BrowserTemporarySessionEndResult {
  ended: boolean;
  /** Why nothing was ended: unknown partition, or another window's session. */
  reason?: "unknown" | "window-mismatch";
}

/**
 * The separate explicit choice that keeps a temporary session's sign-ins: only its site cookies
 * are copied into the regular browser profile. Nothing is promoted without this request.
 */
export interface BrowserTemporarySessionPromoteRequest {
  partition: string;
}

export interface BrowserTemporarySessionPromoteResult {
  promoted: boolean;
  /** How many site cookies were copied into the regular browser profile. */
  cookies: number;
  reason?: "unknown" | "window-mismatch";
}
