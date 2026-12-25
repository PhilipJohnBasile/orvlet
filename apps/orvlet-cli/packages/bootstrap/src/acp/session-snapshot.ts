// Session snapshots for SDK session stores (specs/sdk-session-storage.md): `_orvlet/session/export`
// reads one stored local root session of a folder; `_orvlet/session/import` writes one back as a
// single transaction through the store's task-import path. Neither runs anything.
import { resolve } from "node:path";
import { z } from "zod";
import {
  createTraceId,
  SESSION_ENTRY_MODEL_SELECTION,
  type MessageWithParts,
  type SessionId,
  type SessionInfo,
  type SessionStorePort,
  type TaskImportCommitBundle,
} from "@orvlet/contracts";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { projectIdFromDirectory } from "../app/paths.js";
import { readSessionModelSelection } from "../app/session-store.js";
import { AcpError, AcpErrorCode } from "./protocol.js";

export const SESSION_SNAPSHOT_VERSION = 1;
export const SESSION_SNAPSHOT_MAX_MESSAGES = 10_000;
export const SESSION_SNAPSHOT_MAX_PARTS = 100_000;

const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,200}$/u;
const isoDate = z.string().refine((value) => Number.isFinite(Date.parse(value)), { message: "must be a date" });
const recordId = z.string().min(1).max(512);

const partSchema = z
  .object({ id: recordId, sessionID: recordId, messageID: recordId, type: z.string().min(1).max(64) })
  .passthrough();
const messageSchema = z.object({
  info: z
    .object({
      id: recordId,
      sessionID: recordId,
      role: z.enum(["user", "assistant"]),
      time: z.object({ created: z.number().finite() }).passthrough(),
    })
    .passthrough(),
  parts: z.array(partSchema),
});

export const sessionSnapshotSchema = z
  .object({
    version: z.literal(SESSION_SNAPSHOT_VERSION),
    sessionId: z.string().regex(SESSION_ID),
    cwd: z.string().min(1).max(4096),
    title: z.string().max(1_000),
    createdAt: isoDate,
    updatedAt: isoDate,
    messages: z.array(messageSchema).max(SESSION_SNAPSHOT_MAX_MESSAGES),
    /** The session's own model choice; checked against the registry again when it resumes. */
    modelSelection: z
      .object({ providerId: z.string().min(1).max(256), modelId: z.string().min(1).max(512) })
      .passthrough()
      .optional(),
  })
  .strict();

export type SessionSnapshot = z.infer<typeof sessionSnapshotSchema>;

/**
 * A stored root session of exactly this local folder; never a remote workspace. A fork the SDK made
 * with `_orvlet/session/fork` is a task of its own (its `taskType` is "fork"), so it opens like one.
 */
export function isLocalRootSessionOf(info: SessionInfo, cwd: string): boolean {
  if (info.parentID && info.taskType !== "fork") return false;
  const identity = typeof info.workspaceID === "string" ? info.workspaceID.trim() : "";
  if (identity && (isRemoteWorkspaceIdentity(identity) || resolve(identity) !== cwd)) return false;
  return resolve(info.directory) === cwd;
}

export async function exportSessionSnapshot(
  store: Pick<SessionStorePort, "getSession" | "messages" | "sessionEntries">,
  sessionId: string,
  cwd: string,
): Promise<SessionSnapshot> {
  const info = await store.getSession(sessionId as SessionId);
  if (!info || !isLocalRootSessionOf(info, cwd))
    throw new AcpError(AcpErrorCode.ResourceNotFound, `Session not found: ${sessionId}`);
  const messages = await store.messages({ sessionID: info.id });
  const modelSelection = await readSessionModelSelection(store, info.id).catch(() => undefined);
  return {
    ...(modelSelection ? { modelSelection } : {}),
    version: SESSION_SNAPSHOT_VERSION,
    sessionId: String(info.id),
    cwd,
    title: info.title,
    createdAt: new Date(info.time.created).toISOString(),
    updatedAt: new Date(info.time.updated).toISOString(),
    messages: messages as unknown as SessionSnapshot["messages"],
  };
}

export function parseSessionSnapshot(value: unknown, cwd: string): SessionSnapshot {
  const parsed = sessionSnapshotSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AcpError(AcpErrorCode.InvalidParams, "The session snapshot is invalid.", {
      path: issue?.path.map(String).join(".") ?? "",
    });
  }
  const snapshot = parsed.data;
  if (resolve(snapshot.cwd) !== cwd)
    throw new AcpError(AcpErrorCode.InvalidParams, "The session snapshot belongs to another folder.");
  let parts = 0;
  const messageIds = new Set<string>();
  for (const message of snapshot.messages) {
    if (message.info.sessionID !== snapshot.sessionId || messageIds.has(message.info.id))
      throw new AcpError(AcpErrorCode.InvalidParams, "A snapshot message does not belong to the session.");
    messageIds.add(message.info.id);
    parts += message.parts.length;
    for (const part of message.parts) {
      if (part.sessionID !== snapshot.sessionId || part.messageID !== message.info.id)
        throw new AcpError(AcpErrorCode.InvalidParams, "A snapshot part does not belong to its message.");
    }
  }
  if (parts > SESSION_SNAPSHOT_MAX_PARTS)
    throw new AcpError(AcpErrorCode.InvalidParams, "The session snapshot has too many parts.");
  return snapshot;
}

export async function importSessionSnapshot(
  store: Pick<SessionStorePort, "getSession" | "commitTaskImportBundle" | "saveSessionEntry">,
  snapshot: SessionSnapshot,
  version: string,
): Promise<{ imported: boolean }> {
  const existing = await store.getSession(snapshot.sessionId as SessionId);
  if (existing) {
    if (!isLocalRootSessionOf(existing, resolve(snapshot.cwd)))
      throw new AcpError(AcpErrorCode.InvalidParams, "The session id is already used by another folder.");
    return { imported: false };
  }
  if (!store.commitTaskImportBundle)
    throw new AcpError(AcpErrorCode.InternalError, "This session store cannot import sessions.");
  const sessionId = snapshot.sessionId as SessionId;
  const session: TaskImportCommitBundle["session"] = {
    id: sessionId,
    projectID: projectIdFromDirectory(snapshot.cwd),
    traceID: createTraceId(),
    slug: `sdk-${sessionId.slice(-12).toLowerCase()}`,
    directory: snapshot.cwd,
    path: snapshot.cwd,
    title: snapshot.title,
    version,
    time: { created: Date.parse(snapshot.createdAt), updated: Date.parse(snapshot.updatedAt) },
  };
  await store.commitTaskImportBundle({
    session,
    messages: snapshot.messages as unknown as MessageWithParts[],
  });
  // The model choice is the session's own entry, written right after the transcript; without it a
  // resumed session would have no model.
  if (snapshot.modelSelection && store.saveSessionEntry) {
    const at = Date.parse(snapshot.updatedAt);
    await store.saveSessionEntry({
      id: `${sessionId}:runtime-model-selection`,
      sessionID: sessionId,
      type: SESSION_ENTRY_MODEL_SELECTION,
      touchSession: false,
      time: { created: at, updated: at },
      data: snapshot.modelSelection,
    });
  }
  return { imported: true };
}
