/**
 * Main-agent profiles (specs/agent-profiles.md). The runtime that creates a session resolves the
 * requested profile once and keeps a snapshot (`<cli storage>/session-agent-profiles/<id>.json`);
 * a resumed session applies the snapshot, so editing or deleting the profile file never loosens a
 * task. A snapshot that exists but cannot be read refuses the resume (fail closed).
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { agentProfileHomeKey } from "@orvlet/provider-node";
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import {
  mainAgentProfileSnapshotSchema,
  type MainAgentProfileSnapshot,
} from "@orvlet/shared/agent-profiles";
import { DOT_SETTINGS_PATH_SEGMENTS, parseDotSettingsText, type ParseDotSettingsResult } from "@orvlet/shared/dots";
import {
  isDotProfileId,
  resolveDotProfileSnapshot,
  resolveMainAgentProfileSnapshot,
  type AgentProfile,
} from "@orvlet/core";
import type { Logger } from "@orvlet/contracts";
import { loadOrvletAgentProfiles } from "../subagents.js";

const SNAPSHOT_DIR = "session-agent-profiles";
const PROFILE_HOME_KEY_LENGTH = 32;

function hashProfileHomeKey(parts: readonly unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, PROFILE_HOME_KEY_LENGTH);
}

function workspaceHomeIdentity(
  workspaceIdentity: string | undefined,
  workspacePath: string,
): string {
  return workspaceIdentity?.trim() || resolve(workspacePath);
}

/** The folder whose `agents/` holds user profiles (the same root create-app loads subagents from). */
export function resolveAgentProfileStorageRoot(
  env: NodeJS.ProcessEnv | undefined,
  options: { skipUserConfig?: boolean; skipProjectConfig?: boolean } = {},
): string {
  return resolvePath(
    createConfig({
      env,
      skipUserConfig: options.skipUserConfig,
      skipProjectConfig: options.skipProjectConfig,
    }).config.storage.dir,
  );
}
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class SessionAgentProfileUnreadableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("The agent profile of this task could not be read.", options);
    this.name = "SessionAgentProfileUnreadableError";
  }
}

function snapshotPath(cliStorageRoot: string, sessionId: string): string {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error("session id is not a safe path segment");
  }
  return join(cliStorageRoot, SNAPSHOT_DIR, `${sessionId}.json`);
}

export async function writeSessionAgentProfile(
  cliStorageRoot: string,
  sessionId: string,
  snapshot: MainAgentProfileSnapshot,
): Promise<void> {
  const path = snapshotPath(cliStorageRoot, sessionId);
  await mkdir(join(cliStorageRoot, SNAPSHOT_DIR), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(mainAgentProfileSnapshotSchema.parse(snapshot))}\n`, {
    mode: 0o600,
  });
  await rename(temporary, path);
}

/** The session's snapshot, null when it has none; throws when a snapshot exists but is invalid. */
export async function readSessionAgentProfile(
  cliStorageRoot: string,
  sessionId: string,
): Promise<MainAgentProfileSnapshot | null> {
  if (!SAFE_SESSION_ID.test(sessionId)) return null;
  let text: string;
  try {
    text = await readFile(snapshotPath(cliStorageRoot, sessionId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new SessionAgentProfileUnreadableError({ cause: error });
  }
  try {
    return mainAgentProfileSnapshotSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new SessionAgentProfileUnreadableError({ cause: error });
  }
}

/**
 * Stored (cold-start) session summaries carry no conversation snapshot, so they lost the task's
 * profile identity on every relaunch and Dot tasks disappeared from Activity (specs/dots.md).
 * Adds `{ id, name }` from each session's persisted profile snapshot. A missing or unreadable
 * snapshot adds nothing; it never fails the task list.
 */
export async function withStoredAgentProfiles<T extends { sessionId: string }>(
  cliStorageRoot: string,
  summaries: readonly T[],
): Promise<Array<T & { agentProfile?: { id: string; name: string } }>> {
  return Promise.all(
    summaries.map(async (summary) => {
      const snapshot = await readSessionAgentProfile(cliStorageRoot, summary.sessionId).catch(
        () => null,
      );
      return snapshot
        ? { ...summary, agentProfile: { id: snapshot.id, name: snapshot.name } }
        : summary;
    }),
  );
}

export async function deleteSessionAgentProfile(
  cliStorageRoot: string,
  sessionId: string,
): Promise<void> {
  if (!SAFE_SESSION_ID.test(sessionId)) return;
  await rm(snapshotPath(cliStorageRoot, sessionId), { force: true });
}

/** `~/.orvlet/cli/dot.json` on this machine (specs/dots.md); `HOME` decides the folder. */
export function defaultDotSettingsPath(home: string = homedir()): string {
  return join(home, ...DOT_SETTINGS_PATH_SEGMENTS);
}

/** The dot settings file for a runtime environment: its `HOME`, else the process home. */
export function resolveDotSettingsPath(env: NodeJS.ProcessEnv | undefined): string {
  return defaultDotSettingsPath(env?.HOME?.trim() || homedir());
}

/** Reads the dot settings file; a missing file is "no dot", any other failure is unreadable. */
export async function readDotSettingsFile(filePath: string): Promise<ParseDotSettingsResult> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, settings: null };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return parseDotSettingsText(text);
}

/** Resolves a requested id against the dot, and the project and user Markdown profiles. */
export async function resolveRequestedAgentProfile(input: {
  id: string;
  storageRoot: string;
  workingDirectory: string;
  workspaceIdentity?: string;
  logger?: Logger;
  /** Tests inject profiles instead of reading folders. */
  profiles?: readonly AgentProfile[];
  /** Test seam: the dot settings file (default `~/.orvlet/cli/dot.json`). */
  dotSettingsPath?: string;
}): Promise<MainAgentProfileSnapshot | null> {
  if (isDotProfileId(input.id)) {
    // Read at creation only; the snapshot keeps it for resume (specs/dots.md).
    const loaded = await readDotSettingsFile(input.dotSettingsPath ?? defaultDotSettingsPath());
    return resolveDotProfileSnapshot(input.id, loaded);
  }
  const profiles =
    input.profiles ??
    (
      await loadOrvletAgentProfiles({
        storageRoot: input.storageRoot,
        workingDirectory: input.workingDirectory,
        ...(input.logger ? { logger: input.logger } : {}),
      })
    ).profiles;
  const snapshot = resolveMainAgentProfileSnapshot(input.id, profiles);
  if (!snapshot?.source) return snapshot;
  const workspaceIdentity = workspaceHomeIdentity(input.workspaceIdentity, input.workingDirectory);
  const profileHomeKey = agentProfileHomeKey(snapshot, {
    workspacePath: input.workingDirectory,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
  });
  return mainAgentProfileSnapshotSchema.parse({
    ...snapshot,
    profileHomeKey,
    ...(snapshot.memory && snapshot.memory !== "user"
      ? {
          profileWorkspaceKey: hashProfileHomeKey([
            "agent-profile-workspace-v1",
            workspaceIdentity,
          ]),
        }
      : {}),
  });
}

/**
 * A fork keeps its parent's profile: the fork's runtime starts as a resume, which applies only a
 * snapshot stored under the fork's own id, so the parent's snapshot is copied there first. An
 * unreadable parent snapshot throws (fail closed) instead of leaving the fork unrestricted.
 */
export async function inheritSessionAgentProfile(
  cliStorageRoot: string,
  parentSessionId: string,
  forkSessionId: string,
): Promise<MainAgentProfileSnapshot | null> {
  const snapshot = await readSessionAgentProfile(cliStorageRoot, parentSessionId);
  if (snapshot) await writeSessionAgentProfile(cliStorageRoot, forkSessionId, snapshot);
  return snapshot;
}

/** The session's profile: the snapshot on resume, or the resolved request on create (then persisted). */
export async function establishSessionAgentProfile(input: {
  cliStorageRoot: string;
  storageRoot: string;
  sessionId: string;
  requestedId: string | undefined;
  resume: boolean;
  workingDirectory: string;
  workspaceIdentity?: string;
  logger?: Logger;
  profiles?: readonly AgentProfile[];
  dotSettingsPath?: string;
}): Promise<MainAgentProfileSnapshot | null> {
  const existing = await readSessionAgentProfile(input.cliStorageRoot, input.sessionId);
  if (existing) return existing;
  if (input.resume || !input.requestedId) return null;
  const snapshot = await resolveRequestedAgentProfile({
    id: input.requestedId,
    storageRoot: input.storageRoot,
    workingDirectory: input.workingDirectory,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    ...(input.logger ? { logger: input.logger } : {}),
    ...(input.profiles ? { profiles: input.profiles } : {}),
    ...(input.dotSettingsPath ? { dotSettingsPath: input.dotSettingsPath } : {}),
  });
  if (snapshot) await writeSessionAgentProfile(input.cliStorageRoot, input.sessionId, snapshot);
  return snapshot;
}

/**
 * Live refresh (specs/agent-profiles.md, "Live refresh of generation defaults"): re-reads the profile the
 * task already uses and merges ONLY its generation defaults into the task's stored snapshot. Every other
 * field (tools, read-only, memory, provider isolation) stays as the task's snapshot set it, so a refresh
 * never loosens a task. Returns null when the task has no profile snapshot, the profile no longer
 * resolves, or the defaults did not change.
 */
export async function refreshSessionAgentProfileDefaults(input: {
  cliStorageRoot: string;
  storageRoot: string;
  sessionId: string;
  workingDirectory: string;
  workspaceIdentity?: string;
  logger?: Logger;
  profiles?: readonly AgentProfile[];
  dotSettingsPath?: string;
}): Promise<MainAgentProfileSnapshot | null> {
  const existing = await readSessionAgentProfile(input.cliStorageRoot, input.sessionId);
  if (!existing) return null;
  const fresh = await resolveRequestedAgentProfile({
    id: existing.id,
    storageRoot: input.storageRoot,
    workingDirectory: input.workingDirectory,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    ...(input.logger ? { logger: input.logger } : {}),
    ...(input.profiles ? { profiles: input.profiles } : {}),
    ...(input.dotSettingsPath ? { dotSettingsPath: input.dotSettingsPath } : {}),
  }).catch(() => null);
  if (!fresh) return null;
  if (JSON.stringify(fresh.generationDefaults ?? null) === JSON.stringify(existing.generationDefaults ?? null)) {
    return null;
  }
  const { generationDefaults: _old, ...kept } = existing;
  const merged = mainAgentProfileSnapshotSchema.parse({
    ...kept,
    ...(fresh.generationDefaults ? { generationDefaults: fresh.generationDefaults } : {}),
  });
  await writeSessionAgentProfile(input.cliStorageRoot, input.sessionId, merged);
  return merged;
}
