/* eslint-disable max-lines -- the serialized owner of every enabled read-only link and its listener. */
// The single serialized owner of read-only task links (specs/task-share-read-only-link-row3152.md):
// each link's exact scope, capability hash and loopback listener. Main never reads a workspace; the
// window that created a link answers through the relay. Nothing is persisted. Electron-free.
import { randomUUID } from "node:crypto";
import {
  TASK_SHARE_MAX_ATTACHMENT_BYTES,
  TASK_SHARE_CHUNK_BYTES,
  type TaskShareCursor,
  taskShareCreateInputSchema,
  taskShareSnapshotSchema,
  taskShareStateSchema,
  type TaskShareScope,
  type TaskShareSnapshot,
  type TaskShareState,
} from "@orvlet/shared";
import {
  createTaskShareCapability,
  taskShareCapabilityHash,
  taskShareUrl,
} from "./taskShareCapability.js";
import type { TaskShareRelay } from "./taskShareRelay.js";
import { taskShareAttachmentRequest, taskShareSnapshotRequest } from "./taskShareRelay.js";
import type {
  TaskShareAttachmentBytes,
  TaskShareBackend,
  TaskShareListener,
} from "./taskShareServer.js";

const TASK_SHARE_MAX_LINKS = 20;

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

interface TaskShareRecord {
  id: string;
  scope: TaskShareScope;
  title: string;
  capability: string;
  capabilityHash: string;
  createdAt: number;
  windowId: number;
  listener: TaskShareListener;
}

export interface TaskShareControllerDeps {
  relay: TaskShareRelay;
  now(): number;
  startListener(options: {
    capabilityHash: string;
    backend: TaskShareBackend;
    now(): number;
    onError?: (error: unknown) => void;
  }): Promise<TaskShareListener>;
  logger: Logger;
  onStateChanged?: (state: TaskShareState) => void;
}

function scopeKey(scope: TaskShareScope): string {
  return `${scope.remote ? "remote" : "local"}\u0000${scope.workspace}\u0000${scope.taskId}\u0000${scope.remoteSessionId ?? ""}`;
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    return new Uint8Array(Buffer.from(value, "base64"));
  } catch {
    return null;
  }
}

export class TaskShareController {
  private readonly shares = new Map<string, TaskShareRecord>();
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly unavailableWindows = new Set<number>();

  constructor(private readonly deps: TaskShareControllerDeps) {}

  /** Creation and listener cleanup are serialized; access invalidation happens on admission. */
  private serialized<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  state(): TaskShareState {
    const shares = [...this.shares.values()]
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((share) => ({
        id: share.id,
        taskId: share.scope.taskId,
        title: share.title,
        workspace: share.scope.workspace,
        remote: share.scope.remote,
        ...(share.scope.remoteSessionId ? { remoteSessionId: share.scope.remoteSessionId } : {}),
        url: taskShareUrl(share.listener.port, share.capability),
        createdAt: share.createdAt,
      }));
    return taskShareStateSchema.parse({ shares });
  }

  private broadcast(): void {
    this.deps.onStateChanged?.(this.state());
  }

  create(input: unknown, windowId: number): Promise<TaskShareState> {
    return this.serialized(async () => {
      if (this.closed || this.unavailableWindows.has(windowId)) throw new Error("Sharing is not available.");
      const parsed = taskShareCreateInputSchema.safeParse(input);
      if (!parsed.success) throw new Error("That task cannot be shared.");
      const key = scopeKey(parsed.data);
      const existing = [...this.shares.values()].find((share) => scopeKey(share.scope) === key);
      if (existing) {
        if (existing.windowId === windowId) return this.state();
        // The task moved to another window: the old link's answering window is gone, so end it and
        // create the link the user just asked for in the window that has the task now.
        await this.end(existing);
      }
      if (this.shares.size >= TASK_SHARE_MAX_LINKS) {
        throw new Error(
          `At most ${TASK_SHARE_MAX_LINKS} read-only links can be open. Stop sharing one first.`,
        );
      }
      const scope: TaskShareScope = {
        workspace: parsed.data.workspace,
        remote: parsed.data.remote,
        ...(parsed.data.remoteSessionId ? { remoteSessionId: parsed.data.remoteSessionId } : {}),
        taskId: parsed.data.taskId,
      };
      const probeId = randomUUID();
      const probe = await this.deps.relay.request(windowId, taskShareSnapshotRequest(probeId, scope));
      if (this.closed || this.unavailableWindows.has(windowId)) throw new Error("Sharing is not available.");
      const readable = taskShareSnapshotSchema.safeParse(probe.snapshot);
      if (probe.outcome !== "done" || !readable.success || readable.data.taskId !== scope.taskId) {
        throw new Error("Open this task in its workspace before sharing it.");
      }
      const capability = createTaskShareCapability();
      const capabilityHash = taskShareCapabilityHash(capability);
      let record: TaskShareRecord | null = null;
      const backend: TaskShareBackend = {
        snapshot: (cursor) => this.readSnapshot(record, scope, cursor),
        attachment: (attachmentId, range) => this.readAttachment(record, scope, attachmentId, range),
      };
      let listener: TaskShareListener;
      try {
        listener = await this.deps.startListener({
          capabilityHash,
          backend,
          now: this.deps.now,
          onError: (error) => this.deps.logger.warn("[task-share] listener error", error),
        });
      } catch (error) {
        this.deps.logger.warn("[task-share] link could not start", error);
        throw new Error("The read-only link could not start on this Mac. Try again.");
      }
      if (this.closed || this.unavailableWindows.has(windowId)) {
        await listener.close();
        throw new Error("Sharing is not available.");
      }
      record = {
        id: randomUUID(),
        scope,
        title: parsed.data.title,
        capability,
        capabilityHash,
        createdAt: this.deps.now(),
        windowId,
        listener,
      };
      this.shares.set(record.id, record);
      this.deps.logger.info("[task-share] read-only link started");
      this.broadcast();
      return this.state();
    });
  }

  /**
   * Stop sharing from any of the owner's main windows. The renderer is the trusted owner surface,
   * and the task may have moved to another window since the link was created.
   */
  revoke(shareId: unknown, _windowId: number): Promise<TaskShareState> {
    const share = typeof shareId === "string" ? this.shares.get(shareId) : undefined;
    if (share) {
      this.shares.delete(share.id);
      this.broadcast();
    }
    return this.serialized(async () => {
      if (share) await this.end(share);
      return this.state();
    });
  }

  /** A closed window immediately invalidates its grants and any pending creation. */
  forgetWindow(windowId: number): Promise<TaskShareState> {
    this.unavailableWindows.add(windowId);
    const shares = [...this.shares.values()].filter((share) => share.windowId === windowId);
    for (const share of shares) this.shares.delete(share.id);
    this.deps.relay.forgetWindow(windowId);
    if (shares.length > 0) this.broadcast();
    return this.serialized(async () => {
      for (const share of shares) await this.end(share);
      return this.state();
    });
  }

  shutdown(): Promise<void> {
    this.closed = true;
    const shares = [...this.shares.values()];
    this.shares.clear();
    this.deps.relay.shutdown();
    if (shares.length > 0) this.broadcast();
    return this.serialized(async () => {
      for (const share of shares) await this.end(share);
    });
  }

  private async end(share: TaskShareRecord): Promise<void> {
    this.shares.delete(share.id);
    await share.listener.close();
  }

  private async readSnapshot(
    record: TaskShareRecord | null,
    scope: TaskShareScope,
    cursor?: TaskShareCursor,
  ): Promise<TaskShareSnapshot | null> {
    if (!record || this.closed || !this.shares.has(record.id)) return null;
    const result = await this.deps.relay.request(
      record.windowId,
      taskShareSnapshotRequest(record.id, scope, cursor),
    );
    if (this.closed || !this.shares.has(record.id)) return null;
    if (result.outcome !== "done" || !result.snapshot) {
      if (cursor) return null;
      await this.end(record);
      this.broadcast();
      return null;
    }
    const parsed = taskShareSnapshotSchema.safeParse(result.snapshot);
    if (parsed.success && parsed.data.taskId === scope.taskId) return parsed.data;
    await this.end(record);
    this.broadcast();
    return null;
  }

  private async readAttachment(
    record: TaskShareRecord | null,
    scope: TaskShareScope,
    attachmentId: string,
    range?: { cursor?: TaskShareCursor; offset?: number; binding?: string },
  ): Promise<TaskShareAttachmentBytes | null> {
    if (!record || this.closed || !this.shares.has(record.id)) return null;
    // Re-read the projection now: an id that disappeared with a new projection has no access.
    const snapshot = await this.readSnapshot(record, scope, range?.cursor);
    const attachment = snapshot?.attachments.find((item) => item.id === attachmentId);
    if (!attachment || attachment.available === false || attachment.bytes === undefined) return null;
    const expectedBytes = attachment.bytes;
    const result = await this.deps.relay.request(
      record.windowId,
      taskShareAttachmentRequest(record.id, scope, attachmentId, range),
    );
    if (this.closed || !this.shares.has(record.id)) return null;
    if (result.outcome !== "done" || result.bytesBase64 === undefined) return null;
    const bytes = decodeBase64(result.bytesBase64);
    if (!bytes || bytes.byteLength > (range ? TASK_SHARE_CHUNK_BYTES : TASK_SHARE_MAX_ATTACHMENT_BYTES)) return null;
    if (range) {
      const offset = range.offset ?? 0;
      if (result.totalBytes !== expectedBytes || !result.binding || (range.binding && result.binding !== range.binding) ||
        offset + bytes.byteLength > expectedBytes || result.nextOffset !== (offset + bytes.byteLength < expectedBytes ? offset + bytes.byteLength : null) ||
        (bytes.byteLength === 0 && offset < expectedBytes)) return null;
    } else if (bytes.byteLength !== expectedBytes) return null;
    return {
      bytes,
      ...(range ? { totalBytes: result.totalBytes, binding: result.binding, nextOffset: result.nextOffset } : {}),
      mime: result.mime ?? attachment.mime,
      fileName: result.fileName ?? attachment.fileName,
    };
  }
}
