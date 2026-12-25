// Users, groups and permissions of `orvlet serve` (specs/serve-access-control.md). This module is the
// only writer of `access.db`; the server only reads it through `readAccessSnapshot`. Every change is
// one BEGIN IMMEDIATE transaction.
import { randomBytes } from "node:crypto";
import { chmod, lstat, open, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensurePrivateDir } from "./file-io.js";

export const ACCESS_SCHEMA_VERSION = 1;
const ACCESS_REQUIRED_MARKER = "access.db.required";
export const USER_ROLES = ["admin", "user", "pending"] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const FEATURE_PERMISSIONS = ["agents.view", "runs.view", "runs.start", "runs.control", "sidecars.view"] as const;
export type FeaturePermission = (typeof FEATURE_PERMISSIONS)[number];
const MODES = ["build", "edit", "plan"] as const;
const AGENT_ID = /^(default|reviewer|planner|orchestrator|dot|dot-research|custom:[A-Za-z0-9._-]{1,64})$/u;
const NAME = /^[A-Za-z0-9._-]{1,64}$/u;

export interface AccessUser {
  id: string;
  name: string;
  role: UserRole;
}

/** What the server needs to decide, read in one go. */
export interface AccessSnapshot {
  users: Map<string, AccessUser>;
  /** device id → user id */
  deviceUsers: Map<string, string>;
  /** user id → permissions granted through the user's groups */
  permissions: Map<string, Set<string>>;
}

export class AccessStoreError extends Error {}

function accessRequiredMarkerPath(path: string): string {
  return join(dirname(path), ACCESS_REQUIRED_MARKER);
}

/** Atomically records that this state directory has used SQLite RBAC, before it can be lost. */
export async function ensureAccessDatabaseRequiredMarker(path: string): Promise<void> {
  const markerPath = accessRequiredMarkerPath(path);
  try {
    const handle = await open(markerPath, "wx", 0o600);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = await lstat(markerPath);
  if (!info.isFile()) throw new AccessStoreError("The access database marker is not a regular file.");
  if ((info.mode & 0o777) !== 0o600) await chmod(markerPath, 0o600);
}

/** True when RBAC was initialized before this process; malformed or unreadable markers fail closed. */
export async function accessDatabaseWasInitialized(path: string): Promise<boolean> {
  let info;
  try {
    info = await lstat(accessRequiredMarkerPath(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!info.isFile() || (info.mode & 0o777) !== 0o600)
    throw new AccessStoreError("The access database marker is not a private regular file.");
  return true;
}

/** Validates and normalizes one permission; throws for an unknown one. */
export function normalizePermission(permission: string): string {
  const value = permission.trim();
  if ((FEATURE_PERMISSIONS as readonly string[]).includes(value)) return value;
  if (value.startsWith("workspace:")) {
    const folder = value.slice("workspace:".length);
    if (!isAbsolute(folder)) throw new AccessStoreError("A workspace permission names an absolute folder (workspace:/path).");
    return `workspace:${normalize(folder).replace(/(.)\/$/u, "$1")}`;
  }
  if (value.startsWith("agent:")) {
    if (!AGENT_ID.test(value.slice("agent:".length))) throw new AccessStoreError(`Unknown agent in ${value}.`);
    return value;
  }
  if (value.startsWith("mode:")) {
    if (!(MODES as readonly string[]).includes(value.slice("mode:".length))) throw new AccessStoreError("A mode permission is mode:build, mode:edit or mode:plan.");
    return value;
  }
  throw new AccessStoreError(
    `Unknown permission ${value}. Use ${FEATURE_PERMISSIONS.join(", ")}, workspace:<folder>, agent:<id> or mode:<mode>.`,
  );
}

function checkName(kind: string, name: string): string {
  const trimmed = name.trim();
  if (!NAME.test(trimmed)) throw new AccessStoreError(`A ${kind} name has 1 to 64 letters, digits, '.', '_' or '-'.`);
  return trimmed;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('admin','user','pending')), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS group_members (group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS group_permissions (group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  permission TEXT NOT NULL, PRIMARY KEY (group_id, permission));
CREATE TABLE IF NOT EXISTS device_users (device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE);
`;

export class AccessStore {
  readonly path: string;

  constructor(readonly stateDir: string) {
    this.path = join(stateDir, "access.db");
  }

  private async open(): Promise<DatabaseSync> {
    await ensurePrivateDir(this.stateDir);
    await ensureAccessDatabaseRequiredMarker(this.path);
    const db = new DatabaseSync(this.path, { timeout: 5_000, allowExtension: false });
    await chmod(this.path, 0o600);
    db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE;");
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version === 0) {
      db.exec(`BEGIN IMMEDIATE; ${SCHEMA} PRAGMA user_version = ${ACCESS_SCHEMA_VERSION}; COMMIT;`);
    } else if (version !== ACCESS_SCHEMA_VERSION) {
      db.close();
      throw new AccessStoreError(`${this.path} has schema version ${version}; this Orvlet reads ${ACCESS_SCHEMA_VERSION}.`);
    }
    return db;
  }

  private async change<T>(body: (db: DatabaseSync) => T): Promise<T> {
    const db = await this.open();
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = body(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }

  private async query<T>(body: (db: DatabaseSync) => T): Promise<T> {
    const db = await this.open();
    try {
      return body(db);
    } finally {
      db.close();
    }
  }

  private static userId(db: DatabaseSync, name: string): string {
    const row = db.prepare("SELECT id FROM users WHERE name = ?").get(name) as { id: string } | undefined;
    if (!row) throw new AccessStoreError(`No user ${name}.`);
    return row.id;
  }

  private static groupId(db: DatabaseSync, name: string): string {
    const row = db.prepare("SELECT id FROM groups WHERE name = ?").get(name) as { id: string } | undefined;
    if (!row) throw new AccessStoreError(`No group ${name}.`);
    return row.id;
  }

  async addUser(name: string, role: UserRole = "pending"): Promise<AccessUser> {
    const checked = checkName("user", name);
    if (!USER_ROLES.includes(role)) throw new AccessStoreError("A user role is admin, user or pending.");
    return this.change((db) => {
      if (db.prepare("SELECT 1 FROM users WHERE name = ?").get(checked)) throw new AccessStoreError(`The user ${checked} exists.`);
      const user = { id: randomBytes(9).toString("base64url"), name: checked, role };
      db.prepare("INSERT INTO users (id, name, role, created_at) VALUES (?, ?, ?, ?)").run(user.id, user.name, role, new Date().toISOString());
      return user;
    });
  }

  async setUserRole(name: string, role: UserRole): Promise<void> {
    if (!USER_ROLES.includes(role)) throw new AccessStoreError("A user role is admin, user or pending.");
    return this.change((db) => {
      db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, AccessStore.userId(db, name));
    });
  }

  removeUser(name: string): Promise<void> {
    return this.change((db) => {
      db.prepare("DELETE FROM users WHERE id = ?").run(AccessStore.userId(db, name));
    });
  }

  async addGroup(name: string): Promise<void> {
    const checked = checkName("group", name);
    return this.change((db) => {
      if (db.prepare("SELECT 1 FROM groups WHERE name = ?").get(checked)) throw new AccessStoreError(`The group ${checked} exists.`);
      db.prepare("INSERT INTO groups (id, name, created_at) VALUES (?, ?, ?)").run(randomBytes(9).toString("base64url"), checked, new Date().toISOString());
    });
  }

  removeGroup(name: string): Promise<void> {
    return this.change((db) => {
      db.prepare("DELETE FROM groups WHERE id = ?").run(AccessStore.groupId(db, name));
    });
  }

  async grant(group: string, permission: string): Promise<string> {
    const normalized = normalizePermission(permission);
    return this.change((db) => {
      db.prepare("INSERT OR IGNORE INTO group_permissions (group_id, permission) VALUES (?, ?)").run(AccessStore.groupId(db, group), normalized);
      return normalized;
    });
  }

  async revoke(group: string, permission: string): Promise<void> {
    const normalized = normalizePermission(permission);
    return this.change((db) => {
      db.prepare("DELETE FROM group_permissions WHERE group_id = ? AND permission = ?").run(AccessStore.groupId(db, group), normalized);
    });
  }

  addMember(group: string, user: string): Promise<void> {
    return this.change((db) => {
      db.prepare("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)").run(AccessStore.groupId(db, group), AccessStore.userId(db, user));
    });
  }

  removeMember(group: string, user: string): Promise<void> {
    return this.change((db) => {
      db.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").run(AccessStore.groupId(db, group), AccessStore.userId(db, user));
    });
  }

  linkDevice(deviceId: string, user: string): Promise<void> {
    return this.change((db) => {
      db.prepare("INSERT INTO device_users (device_id, user_id) VALUES (?, ?) ON CONFLICT(device_id) DO UPDATE SET user_id = excluded.user_id").run(
        deviceId,
        AccessStore.userId(db, user),
      );
    });
  }

  unlinkDevice(deviceId: string): Promise<boolean> {
    return this.change((db) => Number(db.prepare("DELETE FROM device_users WHERE device_id = ?").run(deviceId).changes) > 0);
  }

  listUsers(): Promise<Array<AccessUser & { groups: string[] }>> {
    return this.query((db) =>
      (db.prepare("SELECT id, name, role FROM users ORDER BY name").all() as unknown as AccessUser[]).map((user) => ({
        ...user,
        groups: (db.prepare("SELECT g.name FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY g.name").all(user.id) as Array<{ name: string }>).map((row) => row.name),
      })),
    );
  }

  listGroups(): Promise<Array<{ name: string; permissions: string[]; members: string[] }>> {
    return this.query((db) =>
      (db.prepare("SELECT id, name FROM groups ORDER BY name").all() as Array<{ id: string; name: string }>).map((group) => ({
        name: group.name,
        permissions: (db.prepare("SELECT permission FROM group_permissions WHERE group_id = ? ORDER BY permission").all(group.id) as Array<{ permission: string }>).map((row) => row.permission),
        members: (db.prepare("SELECT u.name FROM users u JOIN group_members m ON m.user_id = u.id WHERE m.group_id = ? ORDER BY u.name").all(group.id) as Array<{ name: string }>).map((row) => row.name),
      })),
    );
  }

  /** device id → user name, for `devices list`. */
  deviceUserNames(): Promise<Map<string, string>> {
    return this.query((db) => new Map((db.prepare("SELECT d.device_id AS device, u.name AS name FROM device_users d JOIN users u ON u.id = d.user_id").all() as Array<{ device: string; name: string }>).map((row) => [row.device, row.name])));
  }
}

/** Reads everything the server decides with; undefined when the database does not exist. */
export async function readAccessSnapshot(path: string): Promise<AccessSnapshot | undefined> {
  try {
    await stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // Older databases predate the durable marker. Persist the marker before making their policy visible.
  await ensureAccessDatabaseRequiredMarker(path);
  const db = new DatabaseSync(path, { readOnly: true, timeout: 5_000, allowExtension: false });
  try {
    const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version !== ACCESS_SCHEMA_VERSION) throw new AccessStoreError(`Unexpected access database version ${version}.`);
    const users = new Map((db.prepare("SELECT id, name, role FROM users").all() as unknown as AccessUser[]).map((user) => [user.id, user]));
    const deviceUsers = new Map((db.prepare("SELECT device_id, user_id FROM device_users").all() as Array<{ device_id: string; user_id: string }>).map((row) => [row.device_id, row.user_id]));
    const permissions = new Map<string, Set<string>>();
    for (const row of db.prepare("SELECT m.user_id AS user, p.permission AS permission FROM group_members m JOIN group_permissions p ON p.group_id = m.group_id").all() as Array<{ user: string; permission: string }>) {
      const set = permissions.get(row.user) ?? new Set<string>();
      set.add(row.permission);
      permissions.set(row.user, set);
    }
    return { users, deviceUsers, permissions };
  } finally {
    db.close();
  }
}
