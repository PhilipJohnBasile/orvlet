// Unified parsing tool for remote workspace identity (Workspace Identity restrictions: structure and parsing
// Reuse the unified tool; hand-writing code in business layers (or to dissolve the rules) is forbidden.
// Structure side (for coupling): the packages/ui/src/lib/remoteWorkspaceHistory.ts of
// buildRemoteWorkspaceIdentity — the form of the contract:
//   remote:ssh:<host>:<port>:<username>:<posixPath>
//   remote:wsl:<distro>[:<user>]:<posixPath>
//   remote:docker:<container>:<posixPath>
// In normalizeWorkspacePathForIdentity, path parts are normalized to one (deduplicated) → "/", trailing slash removed,
// empty → "/"), so it always starts with "/"; authority parts are not all separated by "/" (host lowercased, port digits,
// The legal character set for Docker container names/WSL distro names does not include ":" or "/").
// Consumer: CLI v4 createSession's workspaceId (remote panes use R workspaceKey =
// identity) to recover the real workspacePath as the Session workingDirectory.
import type { RemoteTarget } from "./remoteTarget.js";

export type RemoteWorkspaceIdentityKind = "ssh" | "wsl" | "docker" | "devcontainer";

export interface ParsedRemoteWorkspaceIdentity {
  kind: RemoteWorkspaceIdentityKind;
  /** The real path (in POSIX form). */
  workspacePath: string;
}

const REMOTE_IDENTITY_PREFIX = "remote:";

/** Number of authority parts (excluding kind): ssh = host/port/username, all other remote types = a single part. */
const AUTHORITY_SEGMENTS: Record<RemoteWorkspaceIdentityKind, number> = {
  ssh: 3,
  wsl: 1,
  docker: 1,
  devcontainer: 1,
};

function isRemoteWorkspaceIdentityKind(value: string): value is RemoteWorkspaceIdentityKind {
  return value === "ssh" || value === "wsl" || value === "docker" || value === "devcontainer";
}

function normalizeWorkspacePathForIdentity(workspacePath: string): string {
  const normalized = workspacePath.replace(/\\/g, "/").replace(/\/+/g, "/");
  const trimmed = normalized.replace(/^\/+|\/+$/g, "");
  return `/${trimmed}`;
}

/**
 * Unified distances workspace identity. Host, Main and UI Prohibit the self-connection authority;
 * `workspacePath` It is only here to get into the identity key, in fact IO We continue to use the calling route.
 */
export function buildRemoteWorkspaceIdentity(workspacePath: string, target: RemoteTarget): string {
  const normalizedPath = normalizeWorkspacePathForIdentity(workspacePath);
  switch (target.kind) {
    case "ssh":
      return `remote:ssh:${target.host.trim().toLowerCase()}:${target.port ?? 22}:${target.username.trim()}:${normalizedPath}`;
    case "wsl": {
      const distro = target.distro?.trim() || "default";
      const user = target.user?.trim();
      return user
        ? `remote:wsl:${distro}:${user}:${normalizedPath}`
        : `remote:wsl:${distro}:${normalizedPath}`;
    }
    case "devcontainer": {
      const host = target.sshTarget
        ? [
            "ssh",
            target.sshTarget.host.trim().toLowerCase(),
            target.sshTarget.port ?? 22,
            target.sshTarget.username.trim(),
          ].join(":")
        : "local";
      const authority = encodeURIComponent(
        JSON.stringify({ host, workspaceFolder: target.workspaceFolder }),
      );
      return `remote:devcontainer:${authority}:${normalizedPath}`;
    }
    case "docker":
      return `remote:docker:${target.container}:${normalizedPath}`;
  }
}

/**
 * Parses a remote workspace identity string; returns null if not a remote identity.
 * Extracts the remote target kind, connection metadata, and normalized path.
 */
export function parseRemoteWorkspaceIdentity(
  identity: string,
): ParsedRemoteWorkspaceIdentity | null {
  if (!identity.startsWith(REMOTE_IDENTITY_PREFIX)) {
    return null;
  }
  const rest = identity.slice(REMOTE_IDENTITY_PREFIX.length);
  const kindEnd = rest.indexOf(":");
  if (kindEnd <= 0) {
    return null;
  }
  const kind = rest.slice(0, kindEnd);
  if (!isRemoteWorkspaceIdentityKind(kind)) {
    return null;
  }
  // Consumption by part authority; path It may contain ":"(Theoretically posix The path is permitted,
  // So not in whole split — the remaining part is taken after progress path.
  let cursor = kindEnd + 1;
  for (let i = 0; i < AUTHORITY_SEGMENTS[kind]; i++) {
    const next = rest.indexOf(":", cursor);
    if (next <= cursor) {
      return null;
    }
    cursor = next + 1;
  }
  // WSL identity Added optional to distinguish default users from visual users user The old, old analyzer
  // It is only consumed distro, causes user It is wrong and the way identity Total analysis fails. remote route
  // must be "/" Starting, therefore, can be divided without differentiated areas legacy none user Form and manifestation user The format.
  if (kind === "wsl" && rest[cursor] !== "/") {
    const userEnd = rest.indexOf(":", cursor);
    if (userEnd <= cursor) {
      return null;
    }
    cursor = userEnd + 1;
  }
  const workspacePath = rest.slice(cursor);
  if (!workspacePath.startsWith("/")) {
    return null;
  }
  return { kind, workspacePath };
}

/** identity Is it distant? workspace identity (can be parseRemoteWorkspaceIdentity to analyze). */
export function isRemoteWorkspaceIdentity(identity: string): boolean {
  return parseRemoteWorkspaceIdentity(identity) !== null;
}
