// The session catalog serves `orvlet sessions` and the SDK directly from storage (specs/sdk-host-control.md).
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createConfig } from "@orvlet/adapters/config";
import { openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import {
  createTraceId,
  SESSION_ENTRY_MODEL_SELECTION,
  SESSION_TASK_TYPES,
  type MessageWithParts,
  type SessionId,
  type SessionInfo,
  type SessionStorePort,
  type SessionTaskType,
} from "@orvlet/contracts";
import { withoutPrivateShellMessages } from "@orvlet/shared";
import { catalogRequestSchema, SESSION_ID, SESSION_TAG_MAX_COUNT, type CatalogRequest } from "./session-catalog-schema.js";
import { getSessionDbPath, openExistingReadOnlySessionStore, readSessionModelSelection } from "./app/session-store.js";
import { projectIdFromDirectory } from "./app/paths.js";
import {
  listRememberedTemporarySessionIds,
  removeSessionFiles,
  resolveTemporarySessionStorageRoot,
} from "./orvlet-protocol/temporary-sessions.js";
import { deleteWithCheckpointRefs } from "./orvlet-protocol/git-step-checkpoint-files.js";

export const SESSION_TAGS_ENTRY_TYPE = "sdk/session_tags";
const LIST_SCAN_LIMIT = 5_000;

export { catalogRequestSchema, SESSION_TAG_MAX_COUNT, SESSION_TAG_PATTERN, type CatalogRequest } from "./session-catalog-schema.js";

export class SessionCatalogError extends Error {
  constructor(
    readonly code: "not_found" | "invalid" | "busy" | "unsupported",
    message: string,
  ) {
    super(message);
    this.name = "SessionCatalogError";
  }
}

export interface CatalogSession {
  sessionId: string;
  title: string;
  directory: string;
  /** The kind of session (its task type). */
  source: SessionTaskType;
  parentSessionId?: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  tags: string[];
}

export interface CatalogMessage {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  /** Model-only or synthetic: reminders, queue notices, subagent notices. */
  system: boolean;
  text: string;
  parts: Array<{ type: string; [key: string]: unknown }>;
}

type Store = Pick<
  SessionStorePort,
  | "getSession"
  | "listSessions"
  | "messages"
  | "updateSession"
  | "saveSessionEntry"
  | "sessionEntries"
  | "listSessionTree"
  | "listSessionDeletionTree"
  | "deleteIdleSessionTree"
  | "deleteOwnedSessionTree"
  | "commitTaskImportBundle"
>;

const iso = (time: number) => new Date(time).toISOString();

function toCatalogSession(info: SessionInfo, tags: string[]): CatalogSession {
  return {
    sessionId: String(info.id),
    title: info.title,
    directory: info.directory,
    source: info.taskType,
    ...(info.parentID ? { parentSessionId: String(info.parentID) } : {}),
    createdAt: iso(info.time.created),
    updatedAt: iso(info.time.updated),
    archived: info.time.archived !== undefined,
    tags,
  };
}

async function readTags(store: Store, id: SessionId): Promise<string[]> {
  const entries = (await store.sessionEntries?.({ sessionID: id, type: SESSION_TAGS_ENTRY_TYPE })) ?? [];
  const latest = entries.sort((a, b) => b.time.updated - a.time.updated)[0];
  const tags = (latest?.data as { tags?: unknown } | undefined)?.tags;
  return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string") : [];
}

async function requireSession(store: Store, id: string): Promise<SessionInfo> {
  const info = await store.getSession(id as SessionId);
  if (!info) throw new SessionCatalogError("not_found", `Session not found: ${id}`);
  return info;
}

function textOf(message: MessageWithParts): string {
  return message.parts
    .flatMap((part) => (part.type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : []))
    .join("");
}

function isSystem(message: MessageWithParts): boolean {
  const info = message.info as { role: string; synthetic?: boolean; visibility?: string };
  return info.visibility === "model-only" || info.synthetic === true;
}

function toCatalogMessage(message: MessageWithParts): CatalogMessage {
  return {
    id: String(message.info.id),
    role: message.info.role,
    createdAt: iso(message.info.time.created),
    system: isSystem(message),
    text: textOf(message),
    parts: message.parts.map((part) => summarizePart(part as unknown as Record<string, unknown>)),
  };
}

/** A part without bulky payloads: type, text and the names a host needs to show tool activity. */
function summarizePart(part: Record<string, unknown>): { type: string; [key: string]: unknown } {
  const type = String(part.type);
  const keep: Record<string, unknown> = { type };
  for (const key of ["text", "tool", "callID", "toolName", "toolCallId", "filename", "mime", "url"]) {
    if (typeof part[key] === "string") keep[key] = part[key];
  }
  const state = part.state as { status?: unknown } | undefined;
  if (typeof state?.status === "string") keep.status = state.status;
  return keep as { type: string };
}

function encodeCursor(info: SessionInfo): string {
  return Buffer.from(`${info.time.updated}:${info.id}`).toString("base64url");
}

function decodeCursor(cursor: string): { updated: number; id: string } {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const index = text.indexOf(":");
  const updated = Number(text.slice(0, index));
  const id = text.slice(index + 1);
  if (index <= 0 || !Number.isFinite(updated) || !SESSION_ID.test(id))
    throw new SessionCatalogError("invalid", "The cursor is not valid.");
  return { updated, id };
}

/** Markers belong to the chat roots. Older forks and workflow children can have no marker of their own. */
async function temporaryCatalogIds(store: Store, cliStorageRoot: string): Promise<Set<string>> {
  try {
    const roots = await listRememberedTemporarySessionIds(cliStorageRoot, { strict: true });
    const hidden = new Set(roots);
    for (const root of roots) {
      const tree = await store.listSessionTree?.(root as SessionId);
      // The store returns one extra row if a tree exceeds the deletion admission limit.
      if (!tree || tree.length > 10_000) throw new Error("Temporary session tree unavailable.");
      for (const id of tree) hidden.add(id);
    }
    return hidden;
  } catch {
    throw new SessionCatalogError("busy", "Cannot verify temporary session privacy.");
  }
}

export async function listCatalogSessions(
  store: Store,
  request: Extract<CatalogRequest, { op: "list" }>,
  cliStorageRoot = resolveTemporarySessionStorageRoot(process.env),
): Promise<{ sessions: CatalogSession[]; nextCursor?: string }> {
  const hidden = await temporaryCatalogIds(store, cliStorageRoot);
  const sources = request.source ?? SESSION_TASK_TYPES.filter((type) => type === "interactive" || type === "fork");
  const roots = !sources.some((type) => type === "subagent_child" || type === "workflow_child" || type === "nested_workflow_child");
  const infos = await store.listSessions({
    ...(request.directory ? { directory: resolve(request.directory) } : {}),
    ...(roots && !sources.includes("fork") ? { roots: true } : {}),
    taskTypes: [...sources],
    ...(request.includeArchived ? { includeArchived: true } : {}),
    limit: LIST_SCAN_LIMIT,
  });
  // A chat may open or close while the store is reading. Neither snapshot may expose it.
  for (const id of await temporaryCatalogIds(store, cliStorageRoot)) hidden.add(id);
  const visible = infos.filter((info) =>
    !hidden.has(info.id) && (!roots || !info.parentID || info.taskType === "fork"),
  );
  visible.sort((a, b) => b.time.updated - a.time.updated || String(b.id).localeCompare(String(a.id)));
  const after = request.cursor ? decodeCursor(request.cursor) : undefined;
  const remaining = after
    ? visible.filter((info) => info.time.updated < after.updated || (info.time.updated === after.updated && String(info.id) < after.id))
    : visible;
  const out: CatalogSession[] = [];
  let lastScanned: SessionInfo | undefined;
  let exhausted = true;
  for (const info of remaining) {
    const tags = await readTags(store, info.id);
    lastScanned = info;
    if (request.tag && !tags.includes(request.tag)) continue;
    out.push(toCatalogSession(info, tags));
    if (out.length >= request.limit) {
      exhausted = info === remaining[remaining.length - 1];
      break;
    }
  }
  return { sessions: out, ...(!exhausted && lastScanned ? { nextCursor: encodeCursor(lastScanned) } : {}) };
}

async function getCatalogSession(store: Store, request: Extract<CatalogRequest, { op: "get" }>) {
  const info = await requireSession(store, request.sessionId);
  // An SDK program is another app: private `!!` rows stay on the Mac
  // (specs/composer-context-references.md, "Sharing").
  const messages = withoutPrivateShellMessages(await store.messages({ sessionID: info.id }))
    .map(toCatalogMessage)
    .filter((message) => request.includeSystemMessages || !message.system);
  return { session: toCatalogSession(info, await readTags(store, info.id)), messages };
}

async function listSubagents(store: Store, request: Extract<CatalogRequest, { op: "subagents" }>, hidden: ReadonlySet<string>) {
  const root = await requireSession(store, request.sessionId);
  const ids = (await store.listSessionTree?.(root.id)) ?? [];
  const subagents: Array<CatalogSession & { messages: CatalogMessage[] }> = [];
  for (const id of ids) {
    if (id === String(root.id) || hidden.has(id)) continue;
    const info = await store.getSession(id as SessionId);
    if (!info || (info.taskType !== "subagent_child" && info.taskType !== "workflow_child" && info.taskType !== "nested_workflow_child")) continue;
    const messages = withoutPrivateShellMessages(await store.messages({ sessionID: info.id })).map(toCatalogMessage);
    subagents.push({ ...toCatalogSession(info, await readTags(store, info.id)), messages });
  }
  subagents.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { sessionId: String(root.id), subagents };
}

async function renameSession(store: Store, request: Extract<CatalogRequest, { op: "rename" }>) {
  const info = await requireSession(store, request.sessionId);
  const updated = await store.updateSession({
    id: info.id,
    title: request.title,
    titleSource: "custom",
    timeUpdated: Date.now(),
  });
  return { session: toCatalogSession(updated, await readTags(store, info.id)) };
}

async function tagSession(store: Store, request: Extract<CatalogRequest, { op: "tag" }>) {
  const info = await requireSession(store, request.sessionId);
  if (!store.saveSessionEntry) throw new SessionCatalogError("unsupported", "This session store cannot keep tags.");
  const current = await readTags(store, info.id);
  const next =
    request.mode === "set"
      ? request.tags
      : request.mode === "add"
        ? [...current, ...request.tags]
        : current.filter((tag) => !request.tags.includes(tag));
  const unique = [...new Set(next)];
  if (unique.length > SESSION_TAG_MAX_COUNT)
    throw new SessionCatalogError("invalid", `A session keeps at most ${SESSION_TAG_MAX_COUNT} tags.`);
  const now = Date.now();
  await store.saveSessionEntry({
    id: `${info.id}:sdk-session-tags`,
    sessionID: info.id,
    type: SESSION_TAGS_ENTRY_TYPE,
    touchSession: false,
    time: { created: now, updated: now },
    data: { tags: unique },
  });
  return { sessionId: String(info.id), tags: unique };
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(9).toString("base64url").replace(/[^A-Za-z0-9]/gu, "")}`;
}

async function forkSession(store: Store, request: Extract<CatalogRequest, { op: "fork" }>, version: string) {
  const info = await requireSession(store, request.sessionId);
  if (info.parentID && info.taskType !== "fork")
    throw new SessionCatalogError("invalid", "A subagent session cannot be forked on its own.");
  const messages = await store.messages({ sessionID: info.id });
  let kept = messages;
  if (request.atMessageId !== undefined) {
    const index = messages.findIndex((message) => String(message.info.id) === request.atMessageId);
    if (index < 0) throw new SessionCatalogError("invalid", `Message not found in the session: ${request.atMessageId}`);
    kept = messages.slice(0, index + 1);
  }
  const forkId = newId("sess");
  const idMap = new Map<string, string>();
  for (const message of kept) idMap.set(String(message.info.id), newId("msg"));
  const copied = kept.map((message) => {
    const messageId = idMap.get(String(message.info.id))!;
    const info: Record<string, unknown> = {
      ...(message.info as unknown as Record<string, unknown>),
      id: messageId,
      sessionID: forkId,
    };
    const parent = info.parentID;
    if (typeof parent === "string") info.parentID = idMap.get(parent) ?? parent;
    return {
      info,
      parts: message.parts.map((part) => ({
        ...(part as unknown as Record<string, unknown>),
        id: newId("prt"),
        sessionID: forkId,
        messageID: messageId,
      })),
    };
  });
  const now = Date.now();
  if (!store.commitTaskImportBundle)
    throw new SessionCatalogError("unsupported", "This session store cannot create sessions.");
  await store.commitTaskImportBundle({
    session: {
      id: forkId as SessionId,
      projectID: projectIdFromDirectory(info.directory),
      traceID: createTraceId(),
      taskType: "fork",
      slug: `sdk-${forkId.slice(-12).toLowerCase()}`,
      directory: info.directory,
      path: info.path ?? info.directory,
      ...(info.workspaceID ? { workspaceID: info.workspaceID } : {}),
      title: request.title ?? `Fork of ${info.title}`,
      version,
      time: { created: now, updated: now },
    },
    messages: copied as unknown as MessageWithParts[],
  });
  // The fork keeps the source session's own model choice, as a fork made in the app does.
  const modelSelection = await readSessionModelSelection(store, info.id).catch(() => undefined);
  if (modelSelection && store.saveSessionEntry) {
    await store.saveSessionEntry({
      id: `${forkId}:runtime-model-selection`,
      sessionID: forkId as SessionId,
      type: SESSION_ENTRY_MODEL_SELECTION,
      touchSession: false,
      time: { created: now, updated: now },
      data: modelSelection,
    });
  }
  return { sessionId: forkId, copiedMessageCount: copied.length, forkedFrom: String(info.id) };
}

async function deleteSession(store: Store, request: Extract<CatalogRequest, { op: "delete" }>) {
  const info = await requireSession(store, request.sessionId);
  if (info.parentID && info.taskType !== "fork")
    throw new SessionCatalogError("invalid", "A subagent session is deleted with its parent session.");
  try {
    // This connection's own read claim is not a refusal; another process holding the session is.
    if (store.deleteOwnedSessionTree) {
      return await deleteWithCheckpointRefs(store, info.id, () =>
        store.deleteOwnedSessionTree!(info.id, info.workspaceID ? { workspaceId: String(info.workspaceID) } : {}));
    }
    if (!store.deleteIdleSessionTree) throw new SessionCatalogError("unsupported", "This session store cannot delete sessions.");
    const result = await deleteWithCheckpointRefs(store, info.id, () => store.deleteIdleSessionTree!(info.id));
    return { ...result, linkedArtifactsUnknown: true as const };
  } catch (error) {
    if (error instanceof SessionCatalogError) throw error;
    // An agent that has the session open refuses the deletion; nothing is deleted.
    throw new SessionCatalogError("busy", error instanceof Error ? error.message : "The session is in use.");
  }
}

/** Runs one catalog request against an open store. */
export async function runCatalogRequest(
  store: Store,
  request: CatalogRequest,
  version = "0.0.0",
  options: { env?: NodeJS.ProcessEnv; removeFiles?: boolean } = {},
): Promise<unknown> {
  const cliStorageRoot = resolveTemporarySessionStorageRoot(options.env);
  if (request.op === "list") return await listCatalogSessions(store, request, cliStorageRoot);
  const hidden = await temporaryCatalogIds(store, cliStorageRoot);
  if (hidden.has(request.sessionId)) throw new SessionCatalogError("not_found", `Session not found: ${request.sessionId}`);
  switch (request.op) {
    case "get":
      return await getCatalogSession(store, request);
    case "subagents":
      return await listSubagents(store, request, hidden);
    case "rename":
      return await renameSession(store, request);
    case "tag":
      return await tagSession(store, request);
    case "fork":
      return await forkSession(store, request, version);
    case "delete": {
      const result = await deleteSession(store, request);
      if (options.removeFiles) await removeSessionFiles(cliStorageRoot, result.sessionIds, result).catch(() => undefined);
      return { deleted: result.sessionIds };
    }
  }
}

/** Opens the session database for one catalog request without starting an agent. */
export async function runSessionCatalogCommand(input: {
  env?: NodeJS.ProcessEnv;
  request: unknown;
  version?: string;
  store?: Store;
}): Promise<unknown> {
  const parsed = catalogRequestSchema.safeParse(input.request);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new SessionCatalogError("invalid", `${issue?.path.join(".") || "request"}: ${issue?.message ?? "invalid"}`);
  }
  if (input.store) return await runCatalogRequest(input.store, parsed.data, input.version, { env: input.env });
  const request = parsed.data;
  const dbPath = getSessionDbPath(createConfig({ env: input.env }));
  const readOnly = request.op === "list" || request.op === "get" || request.op === "subagents";
  const store = readOnly ? await openExistingReadOnlySessionStore(dbPath) : openStartupSqliteSessionStore({ dbPath });
  if (!store) {
    if (request.op === "list") {
      if (request.cursor) decodeCursor(request.cursor);
      return { sessions: [] };
    }
    throw new SessionCatalogError("not_found", `Session not found: ${request.sessionId}`);
  }
  try {
    return await runCatalogRequest(store, request, input.version, { env: input.env, removeFiles: true });
  } finally {
    store.close();
  }
}
