import { isAbsolute, resolve } from "node:path";
import { stat } from "node:fs/promises";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { createNodeSandboxEnvPort } from "@orvlet/adapters/sandbox-env";
import { resolvePath, type ConfigResult } from "@orvlet/adapters/config";
import {
  SESSION_ENTRY_MODEL_SELECTION,
  parseModelSelectionValue,
  type SessionId,
  type SessionStorePort,
  type CollaborationMode,
  type InputHistoryStorePort,
  type LocalSettingStorePort,
  type ProjectId,
} from "@orvlet/contracts";
import type { ModelSelection } from "@orvlet/provider";
import { StartupTimer } from "../startup-logging.js";

export function isClosableSessionStore(
  store: SessionStorePort,
): store is SessionStorePort & { close(): void } {
  return "close" in store && typeof store.close === "function";
}

export function asInputHistoryStore(store: SessionStorePort): InputHistoryStorePort | undefined {
  const candidate = store as Partial<InputHistoryStorePort>;
  return typeof candidate.recordInputHistory === "function" &&
    typeof candidate.recallPreviousInputHistory === "function"
    ? (store as SessionStorePort & InputHistoryStorePort)
    : undefined;
}

export function asLocalSettingStore(store: SessionStorePort): LocalSettingStorePort | undefined {
  const candidate = store as Partial<LocalSettingStorePort>;
  return typeof candidate.getProjectPermissionMode === "function" &&
    typeof candidate.saveProjectPermissionMode === "function"
    ? (store as SessionStorePort & LocalSettingStorePort)
    : undefined;
}

export function readProjectPermissionMode(
  store: LocalSettingStorePort | undefined,
  projectID: ProjectId,
): CollaborationMode | undefined {
  if (!store) return undefined;
  const mode = store.getProjectPermissionMode(projectID);
  return isPromiseLike(mode) ? undefined : (mode ?? undefined);
}

/** Reads the session's own last explicit choice; it takes precedence over the recovery environment's default value. */
export async function readSessionModelSelection(
  store: Pick<SessionStorePort, "sessionEntries">,
  sessionID: SessionId,
): Promise<ModelSelection | undefined> {
  if (!store.sessionEntries) return undefined;
  const entries = await store.sessionEntries({
    sessionID,
    type: SESSION_ENTRY_MODEL_SELECTION,
  });
  const data = entries.at(-1)?.data;
  const complete = parseModelSelectionValue(data);
  if (complete) return complete;
  // A reasoning error type cannot erase the current model identity that can be restored; a read-only fetch of the new field,
  // Do not borrow old thoughtLevel/message/default additional values: the registry is strictly tested before implementation.
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const current = data as Record<string, unknown>;
    return parseModelSelectionValue({ providerId: current.providerId, modelId: current.modelId });
  }
  return undefined;
}

export function closeSessionStore(store: SqliteSessionStore): void {
  store.close();
}

/** Empty profiles stay empty when inspected. All other startup errors reach the caller. */
export async function openExistingReadOnlySessionStore(dbPath: string): Promise<SqliteSessionStore | undefined> {
  try {
    await stat(dbPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return await SqliteSessionStore.openStartup({ dbPath, readOnly: true });
}

export async function openStartupSessionStore(
  configResult: ConfigResult,
  startupTimer: StartupTimer,
): Promise<SqliteSessionStore> {
  const dbPath = getSessionDbPath(configResult);
  startupTimer.start("Orvlet SQLite migration started", {
    context: { dbPath },
    event: "bootstrap.app.startup.sqlite_migration.started",
    stage: "migrate_session_db",
  });
  const store = await SqliteSessionStore.openStartup(
    { dbPath },
    {
      onProgress: async (progress) => {
        startupTimer.mark("SQLite startup state", {
          event: "bootstrap.app.startup.storage_state",
          stage: "migrate_session_db",
          context: { ...progress },
        });
      },
    },
  );
  startupTimer.mark("Orvlet SQLite migration completed", {
    context: { dbPath },
    event: "bootstrap.app.startup.sqlite_migration.completed",
    stage: "migrate_session_db",
  });
  return store;
}

/** Database file of a session store: the store's own path when it knows it, else the configured one. */
export function sessionStoreDatabasePath(store: SessionStorePort, configResult: ConfigResult): string {
  const candidate = store as Partial<{ getDatabasePath(): string }>;
  return typeof candidate.getDatabasePath === "function" ? candidate.getDatabasePath() : getSessionDbPath(configResult);
}

export function getSessionDbPath(configResult: ConfigResult, workingDirectory?: string): string {
  const configured = configResult.config.storage.sessionDbPath;
  // The stored Worker must not chdir; use the real business cwd, keeping relative paths consistent with the normal Agent.
  if (workingDirectory && !isAbsolute(configured) && !configured.startsWith("~/"))
    return resolve(workingDirectory, configured);
  return resolvePath(configured);
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * SandboxEnv's port, only when a sandbox environment exists (specs/portable-sandbox-environments.md,
 * "Agent tasks"); owner tasks are read from this runtime's own session store.
 */
export async function createAppSandboxEnvPort(env: NodeJS.ProcessEnv, sessionStore: () => SessionStorePort) {
  return await createNodeSandboxEnvPort({ env, lookupSession: async (id) => await sessionStore().getSession(id as SessionId) });
}
