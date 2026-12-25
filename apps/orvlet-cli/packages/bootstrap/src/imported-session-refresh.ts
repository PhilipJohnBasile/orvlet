// Refresh of an explicitly imported conversation when the protocol agent resumes a stored session
// (specs/imported-agent-chat-sync-v153-row-1395.md, "Selected Cursor refresh at resume"). The session
// store stays the only owner of the import provenance; only the recorded source is read. The latest
// result is kept as `runtime/import_sync_status` so the desktop can say when sync stopped.
import { homedir } from "node:os";
import { normalize } from "node:path";
import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import type { ImportSyncSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { refreshCursorImportInStore } from "./cursor-import-refresh.js";

export const SESSION_ENTRY_IMPORT_SYNC_STATUS = "runtime/import_sync_status";
const MAX_MESSAGE_CHARS = 300;

interface ImportSyncStatusEntry {
  source: "cursor";
  status: "needsReview" | "ok";
  message: string;
  at: number;
}

async function readStatus(
  store: Pick<SessionStorePort, "sessionEntries">,
  sessionId: string,
): Promise<ImportSyncStatusEntry | undefined> {
  if (!store.sessionEntries) return undefined;
  const entries = await store.sessionEntries({ sessionID: sessionId as SessionId, type: SESSION_ENTRY_IMPORT_SYNC_STATUS });
  for (const entry of entries) {
    const data = entry.data as Partial<ImportSyncStatusEntry> | undefined;
    if (data?.source === "cursor" && (data.status === "needsReview" || data.status === "ok") && typeof data.message === "string" && typeof data.at === "number") {
      return { source: "cursor", status: data.status, message: data.message.slice(0, MAX_MESSAGE_CHARS), at: data.at };
    }
  }
  return undefined;
}

async function writeStatus(store: Pick<SessionStorePort, "saveSessionEntry">, sessionId: string, data: ImportSyncStatusEntry): Promise<void> {
  if (!store.saveSessionEntry) return;
  await store.saveSessionEntry({
    // One entry per session: the latest refresh result replaces the previous one.
    id: `${sessionId}:import_sync_status`,
    sessionID: sessionId as SessionId,
    type: SESSION_ENTRY_IMPORT_SYNC_STATUS,
    touchSession: false,
    time: { created: data.at, updated: data.at },
    data,
  });
}

/** The snapshot's `importSync` for a session whose last refresh was refused; undefined otherwise. */
export async function readImportSyncSnapshotState(
  store: Pick<SessionStorePort, "sessionEntries"> | undefined,
  sessionId: string,
): Promise<ImportSyncSnapshotState | undefined> {
  if (!store) return undefined;
  const status = await readStatus(store, sessionId);
  return status?.status === "needsReview" ? { source: "cursor", message: status.message, at: status.at } : undefined;
}

export function createImportedSessionRefresher(
  store: SessionStorePort,
  readSource: (composerId: string) => Promise<unknown>,
  env: NodeJS.ProcessEnv,
  now: () => number = Date.now,
): (input: { sessionId: string; directory: string }) => Promise<string> {
  return async ({ sessionId, directory }) => {
    let outcome: string;
    try {
      outcome = await refreshCursorImportInStore(store, {
        sessionId,
        directory,
        owner: normalize(env.HOME?.trim() || homedir()),
        readSource,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await writeStatus(store, sessionId, {
        source: "cursor",
        status: "needsReview",
        message: reason.slice(0, MAX_MESSAGE_CHARS),
        at: now(),
      }).catch(() => undefined);
      throw error;
    }
    if (outcome !== "snapshot" && (await readStatus(store, sessionId).catch(() => undefined))?.status === "needsReview") {
      await writeStatus(store, sessionId, { source: "cursor", status: "ok", message: "", at: now() }).catch(() => undefined);
    }
    return outcome;
  };
}
