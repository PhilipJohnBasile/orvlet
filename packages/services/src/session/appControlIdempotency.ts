import type { ColdPageScope, ColdTaskMessage, ColdTaskMessagesResult, ReadTaskMessagesColdParams } from "./appControlSessionTypes.js";
import { redactSecretText } from "@orvlet/shared/secret-text-redaction";
import { activeColdRows, privateHistoryData, requireScanBudget } from "./appControlSessionProjection.js";
import { projectSessionPage } from "./appControlSessionPage.js";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";
import type { AppControlOperation, OrvletAppControlResponse } from "@orvlet/shared";

export type { ColdTaskMessage, ColdTaskMessagesResult, ReadTaskMessagesColdParams } from "./appControlSessionTypes.js";

const require = createRequire(import.meta.url);
const loadDatabaseSync = (): typeof DatabaseSync =>
  (require("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;

export const DEFAULT_IDEMPOTENCY_TTL_MS = 15 * 60_000;
export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 512;
export const DEFAULT_COLD_READ_LIMIT = 20;
export const MAX_COLD_READ_LIMIT = 100;

export const IDEMPOTENT_APP_CONTROL_OPERATIONS: ReadonlySet<AppControlOperation["kind"]> = new Set([
  "start_task", "message_task", "start_worker", "create_task",
]);

export interface AppControlRequestIdentityInput {
  retryOf?: string;
  toolCallId?: string;
  requestId?: string;
}

/**
 * Resolves the authoritative idempotency key from tool-layer identity:
 * `retryOf ?? toolCallId` (falling back to protocol `requestId` or a fresh UUID).
 * Never requires or trusts the model to invent a synthetic request identifier.
 */
export const resolveAppControlRequestId = (input: AppControlRequestIdentityInput): string =>
  input.retryOf?.trim() || input.toolCallId?.trim() || input.requestId?.trim() || randomUUID();

export const isIdempotentAppControlOperation = (kind: AppControlOperation["kind"]): boolean =>
  IDEMPOTENT_APP_CONTROL_OPERATIONS.has(kind);

/** Formats an unsettled timeout/cancellation notice carrying `[idempotency_key: <requestId>]`. */
export function describeUnsettledCall(input: { operationKind: AppControlOperation["kind"]; requestId: string; reason: "timeout" | "cancelled" }): string {
  const verb = input.reason === "timeout" ? "timed out" : "was cancelled";
  return `App control ${input.operationKind} ${verb} before a receipt was returned; the Host may have already admitted it. Retry the exact same operation with retryOf="${input.requestId}" instead of starting a new request. [idempotency_key: ${input.requestId}]`;
}

/** Clones an error and appends unsettled-call idempotency guidance without mutating the original. */
export function decorateUnsettledCallError(
  error: unknown,
  input: { operationKind: AppControlOperation["kind"]; requestId: string; reason: "timeout" | "cancelled" },
): Error {
  const baseMessage = error instanceof Error ? error.message : String(error);
  const combined = baseMessage.includes(`[idempotency_key: ${input.requestId}]`)
    ? baseMessage
    : `${baseMessage}\n${describeUnsettledCall(input)}`;
  const clone = new Error(combined, error instanceof Error && "cause" in error ? { cause: error.cause } : undefined);
  if (error instanceof Error) {
    clone.name = error.name;
    if (error.stack) clone.stack = error.stack;
    for (const [key, value] of Object.entries(error)) (clone as unknown as Record<string, unknown>)[key] = value;
  }
  return clone;
}

export function fingerprintAppControlOperation(operation: AppControlOperation): string {
  const hash = createHash("sha256");
  const payload =
    operation.kind === "start_task"
      ? { kind: operation.kind, prompt: operation.prompt, title: operation.title ?? null, open: operation.open, isolation: operation.isolation ?? null }
      : operation.kind === "message_task"
        ? { kind: operation.kind, taskId: operation.taskId, message: operation.message }
        : operation.kind === "create_task"
          ? { kind: operation.kind, title: operation.title ?? null }
          : operation.kind === "start_worker"
            ? { kind: operation.kind, prompt: operation.prompt, title: operation.title ?? null, open: operation.open, modelSelection: operation.modelSelection ?? null, externalAgent: operation.externalAgent ?? null }
            : operation;
  return hash.update(JSON.stringify(payload)).digest("hex");
}

interface IdempotencyCacheEntry {
  fingerprint: string;
  createdAt: number;
  expiresAt: number;
  inFlight?: Promise<OrvletAppControlResponse>;
  settled?: OrvletAppControlResponse;
}

export interface AppControlIdempotencyCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

/**
 * Bounded TTL deduplication + single-flight coalescing cache for idempotent session-control writes
 * (`start_task`, `message_task`, etc.), scoped by `(workspaceKey, sessionId, operationKind, requestId)`.
 */
export class AppControlIdempotencyCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, IdempotencyCacheEntry>();

  constructor(options: AppControlIdempotencyCacheOptions = {}) {
    this.ttlMs = options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_IDEMPOTENCY_TTL_MS;
    this.maxEntries = options.maxEntries !== undefined && Number.isInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : DEFAULT_IDEMPOTENCY_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }

  execute(params: {
    workspaceKey: string;
    workspacePath?: string;
    remoteSessionId?: string;
    replayOnly?: boolean;
    sessionId: string;
    operation: AppControlOperation;
    requestId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    run: () => Promise<OrvletAppControlResponse>;
  }): Promise<OrvletAppControlResponse> {
    this.pruneExpired();
    const key = JSON.stringify([
      params.workspaceKey, params.workspacePath, params.remoteSessionId,
      params.sessionId, params.operation.kind, params.requestId,
    ]);
    const fingerprint = fingerprintAppControlOperation(params.operation);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return Promise.resolve({
          ok: false,
          code: "refused",
          message: `Idempotency conflict: requestId "${params.requestId}" was already used with different ${params.operation.kind} input.`,
        });
      }
      this.entries.delete(key);
      this.entries.set(key, existing);
      if (existing.settled) return Promise.resolve(existing.settled);
      if (existing.inFlight) {
        return awaitWithCallerSignal(existing.inFlight, { operationKind: params.operation.kind, requestId: params.requestId, signal: params.signal, timeoutMs: params.timeoutMs });
      }
    }

    if (params.replayOnly) {
      return Promise.resolve({
        ok: false,
        code: "refused",
        message: "No matching receipt remains. Nothing was submitted. Verify the original outcome before requesting new work.",
      });
    }
    if (params.signal?.aborted) {
      return Promise.resolve({ ok: false, code: "failed", message: "App control request cancelled before submission." });
    }
    this.evictIfFull();
    if (this.entries.size >= this.maxEntries) {
      return Promise.resolve({ ok: false, code: "refused", message: "Too many pending app control requests. Nothing was submitted." });
    }
    const now = this.now();
    const entry: IdempotencyCacheEntry = { fingerprint, createdAt: now, expiresAt: now + this.ttlMs };
    const inFlight = Promise.resolve()
      .then(() => params.run())
      .then(
        (response) => {
          entry.inFlight = undefined;
          if (response.ok) {
            entry.settled = response;
            entry.expiresAt = this.now() + this.ttlMs;
          } else if (this.entries.get(key) === entry) {
            this.entries.delete(key);
          }
          return response;
        },
        (error) => {
          if (this.entries.get(key) === entry) this.entries.delete(key);
          throw error;
        },
      );
    inFlight.catch(() => undefined);
    entry.inFlight = inFlight;

    this.entries.set(key, entry);
    return awaitWithCallerSignal(inFlight, { operationKind: params.operation.kind, requestId: params.requestId, signal: params.signal, timeoutMs: params.timeoutMs });
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (!entry.inFlight && entry.expiresAt <= now) this.entries.delete(key);
    }
  }

  private evictIfFull(): void {
    while (this.entries.size >= this.maxEntries) {
      let evicted = false;
      for (const [key, entry] of this.entries) {
        if (entry.inFlight) continue;
        this.entries.delete(key);
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  }
}

function awaitWithCallerSignal(
  inFlight: Promise<OrvletAppControlResponse>,
  options: { operationKind: AppControlOperation["kind"]; requestId: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<OrvletAppControlResponse> {
  const { signal, timeoutMs, operationKind, requestId } = options;
  if (!signal && timeoutMs === undefined) return inFlight;
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, code: "failed", message: describeUnsettledCall({ operationKind, requestId, reason: "cancelled" }) });
  }
  return new Promise<OrvletAppControlResponse>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const settleUnsettled = (reason: "timeout" | "cancelled") => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ ok: false, code: "failed", message: describeUnsettledCall({ operationKind, requestId, reason }) });
    };
    const onAbort = () => settleUnsettled("cancelled");
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => settleUnsettled("timeout"), timeoutMs);
    }
    inFlight.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

// ── Cross-session message source metadata (sessionId-only; never stale title snapshots) ──

/** Persisted cross-session source metadata stores only sessionId; legacy title is read-only fallback. */
export interface CrossSessionMessageSource {
  sessionId: string;
  /** Legacy read-only fallback for pre-migration records; never written on new sends. */
  title?: string;
}

/** Builds clean persisted source metadata containing ONLY `sessionId`. */
export function buildCrossSessionMessageSource(sessionId: string): { sessionId: string } {
  const trimmed = sessionId.trim();
  if (!trimmed) throw new Error("Cross-session message source requires a non-empty sessionId.");
  return { sessionId: trimmed };
}

/** Resolves display text and navigation eligibility live from loaded task metadata. */
export function resolveCrossSessionMessageSourceLabel(
  source: CrossSessionMessageSource,
  lookupLiveTask: (sessionId: string) => { title?: string; workspacePath?: string } | undefined,
): { label: string; clickable: boolean; workspacePath?: string } {
  const live = lookupLiveTask(source.sessionId);
  if (live) {
    return {
      label: live.title?.trim() || source.title?.trim() || source.sessionId,
      clickable: Boolean(live.workspacePath),
      ...(live.workspacePath ? { workspacePath: live.workspacePath } : {}),
    };
  }
  return { label: source.title?.trim() || source.sessionId, clickable: false };
}

// ── Cold SQLite forward pagination reader (never wakes runtime, never mutates unread state) ──

const HIDDEN_REMINDER_SOURCES = new Set([
  "context_prefix", "skills_listing", "todo_reminder", "task_status", "tool_result_warning",
  "runtime_mode", "plan_mode_exit", "output_style", "always_instructions", "date_change",
  "hook_context", "nested_agents_md", "scoped_rule", "shell_environment_change",
  "working_folder_change", "prompt_attachment", "queued_system_notification", "rewind_notice",
  "conversation_fork", "relevant_memory", "composer_context", "plugin_reference",
  "plugin_instructions", "diagnostics", "capability_selection", "post_compact_skills",
  "request_reanchor",
]);

const canonicalWorkspaceKey = (workspace: { workspacePath: string; workspaceIdentity?: string | null }) =>
  workspace.workspaceIdentity?.trim() || workspace.workspacePath;

function parseJsonSafe(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isHiddenMessageRecord(data: Record<string, unknown>, visibleText: string): boolean {
  const role = data.role;
  if (role !== "user" && role !== "assistant") return true;
  if (privateHistoryData(data)) return true;
  const metadata = data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
    ? (data.metadata as Record<string, unknown>)
    : undefined;
  const inputPresentation = metadata?.inputPresentation ?? data.inputPresentation;
  const source = typeof metadata?.source === "string" ? metadata.source : typeof data.source === "string" ? data.source : undefined;
  const semantics = data.semantics as Record<string, unknown> | undefined;
  if ([source, semantics?.source].some(value => typeof value === "string" && HIDDEN_REMINDER_SOURCES.has(value))) return true;
  return role === "user" && inputPresentation !== "task_notification" && visibleText.trimStart().startsWith("<system-reminder>");
}

function extractPartTextAndArtifacts(partRows: readonly { data: string }[], fallbackText: string): { text: string; artifactRefs: string[] } {
  const textSegments: string[] = [];
  const artifactRefs: string[] = [];
  for (const row of partRows) {
    const part = parseJsonSafe(row.data);
    if (!part) throw new Error("Unreadable stored part.");
    if (privateHistoryData(part)) continue;
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      if (!/<\/?system-reminder\b/iu.test(part.text)) textSegments.push(part.text);
    } else if (part.type === "file") {
      const url = typeof part.url === "string" ? part.url : undefined;
      if (url && (url.startsWith("orvlet-artifact://") || url.startsWith("zcode-artifact://"))) {
        artifactRefs.push(url);
      }
    }
  }
  return { text: textSegments.length > 0 ? textSegments.join("\n") : fallbackText, artifactRefs };
}

/**
 * Cold read-only SQLite forward message pagination for `ReadSession(view="messages")`.
 * Opens SQLite with `{ readOnly: true }`, filters hidden system reminders before pagination,
 * enforces workspace identity isolation, respects `session.revert`, never wakes a cold runtime,
 * and never modifies unread or session state.
 */
export function readTaskMessagesCold(params: ReadTaskMessagesColdParams, scope?: ColdPageScope): ColdTaskMessagesResult {
  const limit = Math.min(MAX_COLD_READ_LIMIT, Math.max(1, Math.trunc(params.limit ?? DEFAULT_COLD_READ_LIMIT)));
  let db: DatabaseSync;
  try {
    db = new (loadDatabaseSync())(params.dbPath, { readOnly: true });
  } catch {
    return { ok: false, code: "unavailable", message: "Session transcript database is unavailable." };
  }

  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
    const columns = db.prepare("PRAGMA table_info(session)").all() as Array<{ name?: string }>;
    const hasDeletedColumn = columns.some((column) => column.name === "time_deleted");
    const selectSql = hasDeletedColumn
      ? "SELECT id, directory, workspace_id, revert, time_deleted FROM session WHERE id = ?"
      : "SELECT id, directory, workspace_id, revert FROM session WHERE id = ?";
    const session = db.prepare(selectSql).get(params.sessionId) as
      | { id: string; directory: string; workspace_id: string | null; revert: string | null; time_deleted?: number | null }
      | undefined;

    if (!session || (hasDeletedColumn && session.time_deleted !== null && session.time_deleted !== undefined)) {
      return { ok: false, code: "not_found", message: "Session transcript is not available to read." };
    }

    const expectedKey = canonicalWorkspaceKey(params.workspace);
    const storedKey = canonicalWorkspaceKey({ workspacePath: session.directory, workspaceIdentity: session.workspace_id });
    if (storedKey !== expectedKey || session.directory !== params.workspace.workspacePath) {
      return { ok: false, code: "forbidden", message: "Session belongs to another workspace scope." };
    }

    if (scope) {
      const caller = db.prepare(selectSql).get(scope.callerId) as typeof session | undefined;
      if (!caller || caller.time_deleted != null || caller.directory !== params.workspace.workspacePath ||
        canonicalWorkspaceKey({ workspacePath: caller.directory, workspaceIdentity: caller.workspace_id }) !== expectedKey) {
        return { ok: false, code: "forbidden", message: "The requesting task is unavailable." };
      }
    }
    requireScanBudget(db, params.sessionId);
    const messageRows = db
      .prepare("SELECT id, sequence, time_created, data FROM message WHERE session_id = ? ORDER BY sequence IS NULL, sequence, time_created, rowid")
      .all(params.sessionId) as Array<{ id: string; sequence: number | null; time_created: number; data: string }>;
    const partRows = db
      .prepare("SELECT message_id, data FROM part WHERE session_id = ? ORDER BY message_id, sequence IS NULL, sequence, time_created, id")
      .all(params.sessionId) as Array<{ message_id: string; data: string }>;

    const partsByMessage = new Map<string, Array<{ data: string }>>();
    for (const partRow of partRows) {
      const list = partsByMessage.get(partRow.message_id) ?? [];
      list.push({ data: partRow.data });
      partsByMessage.set(partRow.message_id, list);
    }

    const visible: ColdTaskMessage[] = [];
    for (const row of activeColdRows(messageRows, session.revert)) {
      const data = parseJsonSafe(row.data);
      if (!data) throw new Error("Unreadable stored message.");
      const fallbackText = !scope && typeof data.content === "string" ? data.content : "";
      const { text, artifactRefs } = extractPartTextAndArtifacts(partsByMessage.get(row.id) ?? [], fallbackText);
      if (isHiddenMessageRecord(data, text) || (!text.trim() && (scope || artifactRefs.length === 0))) continue;
      visible.push({
        id: row.id,
        role: data.role as "user" | "assistant",
        text: scope ? redactSecretText(text) : text,
        createdAt: row.time_created,
        ...(!scope && artifactRefs.length > 0 ? { artifactRefs } : {}),
      });
    }

    if (scope) return projectSessionPage(scope, params.sessionId, session.revert, visible, limit, params.cursor);
    let startIndex = 0;
    if (params.cursor !== undefined) {
      const cursorIndex = visible.findIndex((message) => message.id === params.cursor);
      if (cursorIndex < 0) {
        return { ok: false, code: "stale_cursor", message: `Cursor "${params.cursor}" was not found in the active transcript.` };
      }
      startIndex = cursorIndex + 1;
    }

    const page = visible.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + page.length < visible.length;
    return {
      ok: true,
      sessionId: params.sessionId,
      messages: page,
      nextCursor: hasMore && page.length > 0 ? page.at(-1)!.id : null,
      hasMore,
      totalVisibleCount: visible.length,
      coldRead: true,
    };
  } catch {
    return { ok: false, code: "unavailable", message: "Saved session history is unavailable." };
  } finally {
    db.close();
  }
}
