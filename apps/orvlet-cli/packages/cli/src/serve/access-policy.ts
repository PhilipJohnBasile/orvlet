// The access decision of `orvlet serve` for devices linked to a local user
// (specs/serve-access-control.md). The device role is checked separately by the authenticator; this
// adds the user's role and group permissions. The database is re-read when it changes.
import { stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import {
  accessDatabaseWasInitialized,
  ensureAccessDatabaseRequiredMarker,
  readAccessSnapshot,
  type AccessSnapshot,
  type AccessUser,
  type FeaturePermission,
} from "./access-store.js";
import { DOT_AGENT_IDS } from "./config-files.js";
import { ServeApiError } from "./errors.js";

export type AccessGrant =
  | { kind: "device" }
  | { kind: "admin"; user: AccessUser }
  | { kind: "user"; user: AccessUser; permissions: ReadonlySet<string> };

function inside(folder: string, target: string): boolean {
  const rel = relative(folder, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export class ServeAccessControl {
  private snapshot: AccessSnapshot | undefined;
  private stamp = "";
  private hasObservedDatabase = false;

  constructor(private readonly path: string) {}

  private async current(): Promise<AccessSnapshot | undefined> {
    let info;
    try {
      info = await stat(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const required = await accessDatabaseWasInitialized(this.path);
    if (info) {
      this.hasObservedDatabase = true;
      if (!required) await ensureAccessDatabaseRequiredMarker(this.path);
    } else if (this.hasObservedDatabase || required) {
      throw new Error("The access database is missing.");
    }
    const stamp = info ? `${info.mtimeMs}:${info.size}:${info.ino}` : "missing";
    if (stamp !== this.stamp) {
      const snapshot = info ? await readAccessSnapshot(this.path) : undefined;
      if (info && !snapshot) throw new Error("The access database disappeared while it was being read.");
      this.snapshot = snapshot;
      this.stamp = stamp;
    }
    return this.snapshot;
  }

  /** What governs this device: its role alone, or a linked user as well. */
  async resolve(deviceId: string): Promise<AccessGrant> {
    let snapshot: AccessSnapshot | undefined;
    try {
      snapshot = await this.current();
    } catch {
      // Which devices are linked is in the database itself, so an unreadable one fails closed for
      // every device; the owner repairs it from the CLI.
      this.stamp = "";
      throw new ServeApiError("unavailable", "The access database cannot be read.");
    }
    const userId = snapshot?.deviceUsers.get(deviceId);
    if (!snapshot || !userId) return { kind: "device" };
    const user = snapshot.users.get(userId);
    if (!user) throw new ServeApiError("unavailable", "The access database cannot be read.");
    if (user.role === "pending") throw new ServeApiError("forbidden", "This user is waiting for an administrator's approval.");
    if (user.role === "admin") return { kind: "admin", user };
    return { kind: "user", user, permissions: snapshot.permissions.get(user.id) ?? new Set() };
  }
}

export function requireFeature(grant: AccessGrant, feature: FeaturePermission): void {
  if (grant.kind === "user" && !grant.permissions.has(feature))
    throw new ServeApiError("forbidden", `Your groups do not allow ${feature}.`);
}

/** Administrator-only actions: a linked plain user never has them, whatever the device role. */
export function requireAdminUser(grant: AccessGrant): void {
  if (grant.kind === "user") throw new ServeApiError("forbidden", "Only an administrator user can do this.");
}

export function workspaceAllowed(grant: AccessGrant, cwd: string): boolean {
  if (grant.kind !== "user") return true;
  for (const permission of grant.permissions) {
    if (permission.startsWith("workspace:") && inside(permission.slice("workspace:".length), cwd)) return true;
  }
  return false;
}

export function requireWorkspace(grant: AccessGrant, cwd: string): void {
  if (!workspaceAllowed(grant, cwd)) throw new ServeApiError("forbidden", `Your groups do not allow runs in ${cwd}.`);
}

/**
 * The server owner's dot carries that owner's goals and preferences, so a plain linked user may use
 * it only with its own explicit `agent:<id>` permission, even when no other agent is restricted
 * (specs/headless-server.md, "The dot on an always-on host").
 */
export function dotAgentAllowed(grant: AccessGrant, agentId: string): boolean {
  if (grant.kind !== "user" || !DOT_AGENT_IDS.includes(agentId)) return true;
  return grant.permissions.has(`agent:${agentId}`);
}

/** Starting a run: workspace always, agent and mode when the user has any grant of that kind. */
export function requireRunStart(grant: AccessGrant, run: { cwd: string; agentId: string; mode: string }): void {
  if (grant.kind !== "user") return;
  requireWorkspace(grant, run.cwd);
  if (!dotAgentAllowed(grant, run.agentId))
    throw new ServeApiError("forbidden", `Your groups do not allow the agent ${run.agentId}.`);
  const agents = [...grant.permissions].filter((permission) => permission.startsWith("agent:"));
  if (agents.length > 0 && !agents.includes(`agent:${run.agentId}`))
    throw new ServeApiError("forbidden", `Your groups do not allow the agent ${run.agentId}.`);
  const modes = [...grant.permissions].filter((permission) => permission.startsWith("mode:"));
  if (modes.length > 0 && !modes.includes(`mode:${run.mode}`))
    throw new ServeApiError("forbidden", `Your groups do not allow the ${run.mode} mode.`);
}
