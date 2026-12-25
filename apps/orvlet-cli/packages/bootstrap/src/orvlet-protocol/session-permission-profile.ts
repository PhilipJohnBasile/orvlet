/**
 * Permission profiles of tasks (specs/permission-profiles.md). The runtime that creates a session
 * resolves the requested profile from the user-level command sandbox settings, refuses a profile
 * that widens the project's settings without the user's confirmation, and keeps a snapshot
 * (`<cli storage>/session-permission-profiles/<id>.json`). A resumed session applies the snapshot,
 * so editing or deleting the profile never changes a task. An unreadable snapshot refuses the
 * resume (fail closed).
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CommandSandboxSettingsStore } from "@orvlet/adapters/sandbox";
import type { CommandSandboxPolicy, CommandSandboxScope } from "@orvlet/shared/command-sandbox";
import {
  findPermissionProfile,
  permissionProfilePolicy,
  permissionProfileWidening,
  sessionPermissionProfileSnapshotSchema,
  type PermissionProfileRequest,
  type SessionPermissionProfileSnapshot,
} from "@orvlet/shared/permission-profiles";

const SNAPSHOT_DIR = "session-permission-profiles";
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class SessionPermissionProfileUnreadableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The permission profile of this task could not be read.", options);
    this.name = "SessionPermissionProfileUnreadableError";
  }
}

export class PermissionProfileRefusedError extends Error {
  readonly reasonCode: string;
  constructor(reasonCode: string, message: string) {
    super(message);
    this.name = "PermissionProfileRefusedError";
    this.reasonCode = reasonCode;
  }
}

function snapshotPath(cliStorageRoot: string, sessionId: string): string {
  if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("session id is not a safe path segment");
  return join(cliStorageRoot, SNAPSHOT_DIR, `${sessionId}.json`);
}

export async function writeSessionPermissionProfile(
  cliStorageRoot: string,
  sessionId: string,
  snapshot: SessionPermissionProfileSnapshot,
): Promise<void> {
  const path = snapshotPath(cliStorageRoot, sessionId);
  await mkdir(join(cliStorageRoot, SNAPSHOT_DIR), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(sessionPermissionProfileSnapshotSchema.parse(snapshot))}\n`, {
    mode: 0o600,
  });
  await rename(temporary, path);
}

/** The session's snapshot, null when it has none; throws when a snapshot exists but is invalid. */
export async function readSessionPermissionProfile(
  cliStorageRoot: string,
  sessionId: string,
): Promise<SessionPermissionProfileSnapshot | null> {
  if (!SAFE_SESSION_ID.test(sessionId)) return null;
  let text: string;
  try {
    text = await readFile(snapshotPath(cliStorageRoot, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SessionPermissionProfileUnreadableError({ cause: error });
  }
  try {
    return sessionPermissionProfileSnapshotSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new SessionPermissionProfileUnreadableError({ cause: error });
  }
}

export async function deleteSessionPermissionProfile(cliStorageRoot: string, sessionId: string): Promise<void> {
  if (!SAFE_SESSION_ID.test(sessionId)) return;
  await rm(snapshotPath(cliStorageRoot, sessionId), { force: true });
}

/** A fork keeps its parent's profile; an unreadable parent snapshot throws (fail closed). */
export async function inheritSessionPermissionProfile(
  cliStorageRoot: string,
  parentSessionId: string,
  forkSessionId: string,
): Promise<SessionPermissionProfileSnapshot | null> {
  const snapshot = await readSessionPermissionProfile(cliStorageRoot, parentSessionId);
  if (snapshot) await writeSessionPermissionProfile(cliStorageRoot, forkSessionId, snapshot);
  return snapshot;
}

/**
 * Resolves a requested profile against the settings file and the project's effective policy.
 * Refuses an unknown id, a user profile from an unusable file, and an unconfirmed widening.
 */
export async function resolveRequestedPermissionProfile(input: {
  request: PermissionProfileRequest;
  scope: CommandSandboxScope;
  store: Pick<CommandSandboxSettingsStore, "readSettings" | "resolve">;
}): Promise<SessionPermissionProfileSnapshot> {
  const loaded = await input.store.readSettings();
  const entry = findPermissionProfile(loaded.error ? undefined : loaded.settings, input.request.id);
  if (!entry) {
    throw new PermissionProfileRefusedError(
      "fault.permissionProfile.notFound",
      loaded.error && !findPermissionProfile(undefined, input.request.id)
        ? `Permission profile ${input.request.id} could not be read: ${loaded.error}`
        : `Permission profile ${input.request.id} was not found.`,
    );
  }
  // The project's effective policy as the agent enforces it (an unusable file is Full access).
  const project = await input.store.resolve({
    ...(input.scope.workspaceRoot ? { workspaceRoot: input.scope.workspaceRoot } : {}),
    ...(input.scope.workspaceIdentity ? { workspaceIdentity: input.scope.workspaceIdentity } : {}),
  });
  const policy = permissionProfilePolicy(entry.id, entry.profile);
  const widening = permissionProfileWidening(project.policy, policy);
  if (widening.length > 0 && input.request.allowWidening !== true) {
    throw new PermissionProfileRefusedError(
      "fault.permissionProfile.wideningNotConfirmed",
      `The permission profile ${entry.profile.name} allows more than this project's settings (${widening.join(" ")}) Confirm it in the composer first.`,
    );
  }
  return { id: entry.id, name: entry.profile.name, policy: snapshotPolicy(policy) };
}

function snapshotPolicy(policy: CommandSandboxPolicy): SessionPermissionProfileSnapshot["policy"] {
  return {
    mode: policy.mode,
    network: policy.network,
    autoApprove: policy.autoApprove,
    ...(policy.extraWritableRoots?.length ? { extraWritableRoots: [...policy.extraWritableRoots] } : {}),
    ...(policy.allowedDomains?.length ? { allowedDomains: [...policy.allowedDomains] } : {}),
    ...(policy.networkPresets?.length ? { networkPresets: [...policy.networkPresets] } : {}),
    ...(policy.denyRead?.length ? { denyRead: [...policy.denyRead] } : {}),
  };
}

/** The session's profile: the snapshot on resume, or the resolved request on create (then persisted). */
export async function establishSessionPermissionProfile(input: {
  cliStorageRoot: string;
  sessionId: string;
  request: PermissionProfileRequest | undefined;
  resume: boolean;
  scope: CommandSandboxScope;
  env?: NodeJS.ProcessEnv;
  /** Test seam. */
  store?: Pick<CommandSandboxSettingsStore, "readSettings" | "resolve">;
}): Promise<SessionPermissionProfileSnapshot | null> {
  const existing = await readSessionPermissionProfile(input.cliStorageRoot, input.sessionId);
  if (existing) return existing;
  if (input.resume || !input.request) return null;
  const snapshot = await resolveRequestedPermissionProfile({
    request: input.request,
    scope: input.scope,
    store: input.store ?? new CommandSandboxSettingsStore((input.env ? { env: input.env } : {})),
  });
  await writeSessionPermissionProfile(input.cliStorageRoot, input.sessionId, snapshot);
  return snapshot;
}

/** Runtime configuration derived from a snapshot. */
export function sessionPermissionProfileRuntimeConfig(snapshot: SessionPermissionProfileSnapshot): {
  permissionProfile: { id: string; name: string; policy: CommandSandboxPolicy };
} {
  return {
    permissionProfile: {
      id: snapshot.id,
      name: snapshot.name,
      policy: { ...snapshot.policy, profile: snapshot.id },
    },
  };
}
