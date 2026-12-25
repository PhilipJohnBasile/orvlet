// The single Local Host owner of held guest requests for `/collab` (specs/collab-guest-inbox-row3155.md).
// It owns the records and their disposable copies per exact task scope, enforces the limits and, on the
// owner's Send, calls the existing task prompt path. It never changes mode, model, approvals or tools;
// the task's current permission mode and CommandInbox admission stay authoritative.
import { randomUUID } from "node:crypto";
import { mkdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import {
  COLLAB_GUEST_TURN_DISALLOWED_TOOLS,
  COLLAB_INBOX_MAX_HELD_BYTES,
  COLLAB_INBOX_MAX_REQUEST_BYTES,
  buildCollabHeldRequestPromptText,
  collabInboxEndShareParamsSchema,
  collabInboxHoldParamsSchema,
  collabInboxListParamsSchema,
  collabInboxRequestParamsSchema,
  collabInboxRetainGuestsParamsSchema,
  type CollabInboxChange,
  type CollabInboxHoldAdmission,
  type CollabInboxHoldParams,
  type CollabInboxListParams,
  type CollabInboxRequestParams,
  type CollabInboxRequestView,
  type CollabInboxRetainGuestsParams,
  type CollabInboxSendAdmission,
  type OrvletPromptAttachment,
} from "@orvlet/shared";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { ICollabInboxService } from "./collabInbox.js";
import type { ReportMcpTaskTransition } from "../mcp-events/projectMilestones.js";
import { requestView as view, taskKey, type HeldFile, type HeldRecord } from "./collabInboxRecords.js";
import {
  CollabInboxFileError,
  copyOwnedFile,
  inspectStagedFile,
  removeOwnedDirectory,
  removeOwnedFile,
  removeStaleOwnedDirectories,
  type InspectedInboxFile,
} from "./collabInboxFiles.js";

export interface CollabInboxTaskPort {
  sendPrompt(params: {
    taskId: string;
    workspacePath?: string;
    workspaceIdentity?: string;
    remoteSessionId?: string;
    traceId: string;
    content: string;
    attachments?: OrvletPromptAttachment[];
    toolDenylist?: string[];
    clientLabel?: string;
  }): Promise<void>;
}

export interface CollabInboxOwnerOptions {
  /** The owner's own cache root; only paths created below it are ever deleted. */
  rootDir(): string;
  tasks: CollabInboxTaskPort;
  reportMcpTransition?: ReportMcpTaskTransition;
  now?: () => number;
  logger?: Pick<ReturnType<typeof createServiceLogger>, "info" | "warn">;
}

function safeFileName(name: string): string {
  return name.replace(/[\\/]/gu, "_").replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 200) || "file";
}

function messageForFileError(error: CollabInboxFileError): string {
  if (error.code === "too_large") return "The request is larger than 10 MB.";
  if (error.code === "image_type") return "Images must be PNG, JPEG, GIF or WebP.";
  if (error.code === "file_changed") return "The uploaded file changed before it was held.";
  return "The uploaded file is not available.";
}

export interface CollabInboxOwnerService extends ICollabInboxService {
  /** Host shutdown: removes held and forwarded copies this owner created. */
  dispose(): Promise<void>;
  /** Sync Host teardown starts the same cleanup. */
  disposeAll(): void;
  /** Async Host teardown waits for the same cleanup. */
  disposeAllAndWait(): Promise<void>;
}

export function createCollabInboxOwner(options: CollabInboxOwnerOptions): CollabInboxOwnerService {
  const logger = options.logger ?? createServiceLogger("collab-inbox");
  const now = options.now ?? Date.now;
  const changes = new Emitter<CollabInboxChange>();
  const records = new Map<string, HeldRecord>();
  const cancelledRequests = new Set<string>();
  const cancelKey = (p: CollabInboxRequestParams) => `${p.sessionId}\u0000${taskKey(p.task)}\u0000${p.requestId}`;
  const closedSessions = new Set<string>();
  const guestRetention = new Map<string, Set<string>>();
  const forwardedFiles = new Set<string>();
  let operation: Promise<unknown> = Promise.resolve();

  const serialize = <T>(run: () => Promise<T>): Promise<T> => {
    const next = operation.then(run, run);
    operation = next.catch(() => undefined);
    return next;
  };

  const root = () => {
    const value = options.rootDir();
    if (!value) throw new Error("The inbox has no cache directory.");
    return value;
  };
  void removeStaleOwnedDirectories(root(), 24 * 60 * 60_000).catch(() => undefined);

  const removeRecordFiles = async (record: HeldRecord): Promise<void> => {
    const ownedRoot = root();
    for (const file of record.files) await removeOwnedFile(file.path, ownedRoot);
    await removeOwnedDirectory(record.directory, ownedRoot);
  };

  const removeHeld = async (record: HeldRecord, resolution: "closed" | "dismissed" | "sent" = "closed") => {
    if (records.get(record.requestId) !== record) return;
    records.delete(record.requestId);
    if (resolution !== "sent") await removeRecordFiles(record);
    await options.reportMcpTransition?.(record.task, { requestId: record.requestId, resolution, at: now() });
  };

  const dropRecords = async (predicate: (record: HeldRecord) => boolean): Promise<number> => {
    let dropped = 0;
    for (const record of records.values()) {
      if (record.status === "sending" || !predicate(record)) continue;
      await removeHeld(record);
      dropped += 1;
    }
    return dropped;
  };

  const emit = (record: HeldRecord) => changes.fire({ sessionId: record.sessionId, taskId: record.task.taskId });

  const heldBytesForTask = (key: string): number => {
    let total = 0;
    for (const record of records.values()) {
      if (record.taskKey === key) total += record.files.reduce((sum, file) => sum + file.bytes, 0);
    }
    return total;
  };

  const disposeOwner = (): Promise<void> =>
    serialize(async () => {
      const ownedRoot = root();
      for (const record of records.values()) await removeRecordFiles(record);
      records.clear();
      for (const path of forwardedFiles) await removeOwnedFile(path, ownedRoot);
      forwardedFiles.clear();
      changes.dispose();
    });

  return {
    onDidChange: changes.event,

    async hold(input: CollabInboxHoldParams): Promise<CollabInboxHoldAdmission> {
      const parsed = collabInboxHoldParamsSchema.safeParse(input);
      if (!parsed.success) return { ok: false, code: "invalid", message: "That request is not valid." };
      const params = parsed.data;
      return serialize(async () => {
        if (cancelledRequests.has(cancelKey(params)) || closedSessions.has(params.sessionId)) {
          return { ok: false, code: "stale", message: "This sharing session ended." } as const;
        }
        const allowed = guestRetention.get(params.sessionId);
        if (allowed && !allowed.has(params.guestId)) {
          return { ok: false, code: "stale", message: "You are no longer in this session." } as const;
        }
        const existing = records.get(params.requestId);
        if (existing) {
          if (
            existing.sessionId === params.sessionId &&
            existing.taskKey === taskKey(params.task) &&
            existing.guestId === params.guestId
          ) {
            return { ok: true, request: view(existing) } as const;
          }
          return { ok: false, code: "invalid", message: "That request id is already in use." } as const;
        }
        if (params.files.length > 0 && new Set(params.files.map((file) => file.fileId)).size !== params.files.length) {
          return { ok: false, code: "invalid", message: "One file was listed twice." } as const;
        }
        const requestBytes = params.files.reduce((sum, file) => sum + file.bytes, 0);
        if (requestBytes > COLLAB_INBOX_MAX_REQUEST_BYTES || params.files.some((file) => file.bytes > COLLAB_INBOX_MAX_REQUEST_BYTES)) {
          return { ok: false, code: "too_large", message: "The request is larger than 10 MB." } as const;
        }
        const key = taskKey(params.task);
        if (heldBytesForTask(key) + requestBytes > COLLAB_INBOX_MAX_HELD_BYTES) {
          return { ok: false, code: "held_limit", message: "The host's held-request inbox is full (20 MB)." } as const;
        }
        const inspected: InspectedInboxFile[] = [];
        try {
          for (const file of params.files) inspected.push(await inspectStagedFile(file));
        } catch (error) {
          if (error instanceof CollabInboxFileError) {
            return { ok: false, code: error.code === "too_large" ? "too_large" : error.code === "image_type" ? "image_type" : "invalid", message: messageForFileError(error) } as const;
          }
          throw error;
        }
        const directory = join(root(), "held", randomUUID());
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const stored: HeldFile[] = [];
        try {
          for (const [index, file] of params.files.entries()) {
            const ownedPath = await copyOwnedFile(file.path, directory, randomUUID(), inspected[index]!, file.bytes);
            stored.push({
              fileId: file.fileId,
              name: safeFileName(file.name),
              mediaType: inspected[index]!.mediaType,
              bytes: file.bytes,
              path: ownedPath,
            });
          }
        } catch (error) {
          await removeOwnedDirectory(directory, root());
          if (error instanceof CollabInboxFileError) {
            return { ok: false, code: error.code === "too_large" ? "too_large" : error.code === "image_type" ? "image_type" : "invalid", message: messageForFileError(error) } as const;
          }
          logger.warn(undefined, "[collab-inbox] holding a request failed", error);
          return { ok: false, code: "invalid", message: "The request could not be held." } as const;
        }
        if (cancelledRequests.has(cancelKey(params)) || closedSessions.has(params.sessionId)) {
          await removeOwnedDirectory(directory, root());
          return { ok: false, code: "stale", message: "This upload was cancelled." } as const;
        }
        const record: HeldRecord = {
          requestId: params.requestId,
          commandId: `collab-${randomUUID()}`,
          sessionId: params.sessionId,
          taskKey: key,
          task: params.task,
          guestId: params.guestId,
          guest: params.guest,
          text: params.text,
          receivedAt: now(),
          status: "held",
          directory,
          files: stored,
        };
        records.set(record.requestId, record);
        await options.reportMcpTransition?.(record.task, { requestId: record.requestId, at: record.receivedAt });
        logger.info(undefined, `[collab-inbox] held a request (${record.files.length} files, ${requestBytes} bytes)`);
        emit(record);
        return { ok: true, request: view(record) } as const;
      });
    },

    async list(input: CollabInboxListParams): Promise<CollabInboxRequestView[]> {
      const parsed = collabInboxListParamsSchema.safeParse(input);
      if (!parsed.success) return [];
      const key = taskKey(parsed.data.task);
      return [...records.values()]
        .filter((record) => record.sessionId === parsed.data.sessionId && record.taskKey === key)
        .sort((left, right) => left.receivedAt - right.receivedAt)
        .map(view);
    },

    async send(input: CollabInboxRequestParams): Promise<CollabInboxSendAdmission> {
      const parsed = collabInboxRequestParamsSchema.safeParse(input);
      if (!parsed.success) return { ok: false, code: "not_found", message: "That held request no longer exists." };
      const params = parsed.data;
      // The admission segment is serialized; the task prompt itself runs outside the lock so a
      // Dismiss can answer busy and another Send cannot start a second prompt.
      const prepared = await serialize(
        async (): Promise<
          { ok: false; code: "not_found" | "stale" | "busy" | "file_changed"; message: string } | {
            ok: true;
            record: HeldRecord;
            attachments: OrvletPromptAttachment[];
          }
        > => {
          const record = records.get(params.requestId);
          if (!record) return { ok: false, code: "not_found", message: "That held request no longer exists." };
          if (record.sessionId !== params.sessionId || record.taskKey !== taskKey(params.task)) {
            return { ok: false, code: "stale", message: "This sharing session or task changed." };
          }
          if (cancelledRequests.has(cancelKey({ requestId: record.requestId, sessionId: record.sessionId, task: record.task })) || closedSessions.has(record.sessionId)) {
            await removeHeld(record);
            return { ok: false, code: "stale", message: "This sharing session ended." };
          }
          const allowed = guestRetention.get(record.sessionId);
          if (allowed && !allowed.has(record.guestId)) {
            await removeHeld(record);
            return { ok: false, code: "stale", message: "You are no longer in this session." };
          }
          if (record.status === "sending") {
            return { ok: false, code: "busy", message: "This request is already being sent." };
          }
          for (const file of record.files) {
            const info = await lstat(file.path).catch(() => null);
            if (!info?.isFile() || info.isSymbolicLink() || info.size !== file.bytes) {
              await removeHeld(record);
              return { ok: false, code: "file_changed", message: "A held file changed, so the request was dropped." };
            }
          }
          record.status = "sending";
          emit(record);
          const attachments: OrvletPromptAttachment[] = record.files.map((file) =>
            file.mediaType.startsWith("image/")
              ? { kind: "image", filename: file.name, mimeType: file.mediaType, sizeBytes: file.bytes, localPath: file.path }
              : { kind: "file", filename: file.name, mimeType: file.mediaType, sizeBytes: file.bytes, localPath: file.path },
          );
          return { ok: true, record, attachments };
        },
      );
      if (!prepared.ok) return prepared;
      let sent = true;
      try {
        await options.tasks.sendPrompt({
          taskId: prepared.record.task.taskId,
          workspacePath: prepared.record.task.workspacePath,
          workspaceIdentity: prepared.record.task.workspaceIdentity,
          ...(prepared.record.task.remoteSessionId ? { remoteSessionId: prepared.record.task.remoteSessionId } : {}),
          traceId: prepared.record.commandId,
          content: buildCollabHeldRequestPromptText(prepared.record.guest, prepared.record.text),
          ...(prepared.attachments.length > 0 ? { attachments: prepared.attachments } : {}),
          toolDenylist: [...COLLAB_GUEST_TURN_DISALLOWED_TOOLS],
          clientLabel: "collab-held-request",
        });
      } catch (error) {
        sent = false;
        logger.warn(undefined, "[collab-inbox] sending a held request failed", error);
      }
      return serialize(async (): Promise<CollabInboxSendAdmission> => {
        const record = prepared.record;
        if (sent) {
          for (const file of record.files) forwardedFiles.add(file.path);
          await removeHeld(record, "sent");
          logger.info(undefined, `[collab-inbox] a held request was sent (${record.files.length} files)`);
          emit(record);
          return { ok: true };
        }
        if (cancelledRequests.has(cancelKey({ requestId: record.requestId, sessionId: record.sessionId, task: record.task })) || closedSessions.has(record.sessionId)) {
          await removeHeld(record);
          return { ok: false, code: "stale", message: "This sharing session ended." };
        }
        const allowed = guestRetention.get(record.sessionId);
        if (allowed && !allowed.has(record.guestId)) {
          await removeHeld(record);
          return { ok: false, code: "stale", message: "You are no longer in this session." };
        }
        if (records.get(record.requestId) === record) {
          record.status = "held";
          emit(record);
        }
        return { ok: false, code: "send_failed", message: "The task could not take the request." };
      });
    },

    async cancel(input: CollabInboxRequestParams) {
      const parsed = collabInboxRequestParamsSchema.safeParse(input);
      if (!parsed.success) return { ok: true } as const;
      const params = parsed.data;
      // Fence before waiting for a copying hold. Cancellation cannot retract admitted input.
      cancelledRequests.add(cancelKey(params));
      return serialize(async () => {
        const record = records.get(params.requestId);
        if (!record || record.sessionId !== params.sessionId || record.taskKey !== taskKey(params.task)) return { ok: true } as const;
        if (record.status === "sending") return { ok: false, code: "busy", message: "This request is already being sent." } as const;
        await removeHeld(record);
        emit(record);
        return { ok: true } as const;
      });
    },

    async dismiss(input: CollabInboxRequestParams) {
      const parsed = collabInboxRequestParamsSchema.safeParse(input);
      if (!parsed.success) return { ok: true } as const;
      const params = parsed.data;
      return serialize(async () => {
        const record = records.get(params.requestId);
        if (!record) return { ok: true } as const;
        if (record.sessionId !== params.sessionId || record.taskKey !== taskKey(params.task)) {
          return { ok: false, code: "busy", message: "This request belongs to another sharing session." } as const;
        }
        if (record.status === "sending") {
          return { ok: false, code: "busy", message: "This request is already being sent." } as const;
        }
        await removeHeld(record, "dismissed");
        logger.info(undefined, "[collab-inbox] a held request was dismissed");
        emit(record);
        return { ok: true } as const;
      });
    },

    async endShare(input) {
      const parsed = collabInboxEndShareParamsSchema.safeParse(input);
      if (!parsed.success) return 0;
      return serialize(async () => {
        closedSessions.add(parsed.data.sessionId);
        guestRetention.delete(parsed.data.sessionId);
        const taskId = [...records.values()].find((record) => record.sessionId === parsed.data.sessionId)?.task.taskId ?? "";
        const dropped = await dropRecords((record) => record.sessionId === parsed.data.sessionId);
        if (dropped > 0) changes.fire({ sessionId: parsed.data.sessionId, taskId });
        logger.info(undefined, `[collab-inbox] sharing ended; dropped ${dropped} held request${dropped === 1 ? "" : "s"}`);
        return dropped;
      });
    },

    async retainGuests(input: CollabInboxRetainGuestsParams) {
      const parsed = collabInboxRetainGuestsParamsSchema.safeParse(input);
      if (!parsed.success) return 0;
      return serialize(async () => {
        const keep = new Set(parsed.data.guestIds);
        guestRetention.set(parsed.data.sessionId, keep);
        const taskId = [...records.values()].find((record) => record.sessionId === parsed.data.sessionId)?.task.taskId ?? "";
        const dropped = await dropRecords(
          (record) => record.sessionId === parsed.data.sessionId && !keep.has(record.guestId),
        );
        if (dropped > 0) changes.fire({ sessionId: parsed.data.sessionId, taskId });
        return dropped;
      });
    },

    async dispose() {
      await disposeOwner();
    },

    disposeAll() {
      void disposeOwner().catch(() => undefined);
    },

    async disposeAllAndWait() {
      await disposeOwner().catch(() => undefined);
    },
  };
}
