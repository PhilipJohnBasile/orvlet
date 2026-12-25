// Main → window read relay for read-only task links
// (specs/task-share-read-only-link-row3152.md, "Ownership"). Main owns the pending read; the window
// that created the share answers from its own conversation lease. Electron-free.
import { randomUUID } from "node:crypto";
import type { TaskShareReadRequest, TaskShareReadResult, TaskShareScope, TaskShareCursor } from "@orvlet/shared";

export const TASK_SHARE_READ_TIMEOUT_MS = 20_000;

interface PendingRead {
  windowId: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: TaskShareReadResult) => void;
}

export function taskShareSnapshotRequest(
  shareId: string,
  scope: TaskShareScope,
  cursor?: TaskShareCursor,
): TaskShareReadRequest {
  return { kind: "snapshot", requestId: randomUUID(), shareId, scope, ...(cursor ? { cursor } : {}) };
}

export function taskShareAttachmentRequest(
  shareId: string,
  scope: TaskShareScope,
  attachmentId: string,
  range?: { cursor?: TaskShareCursor; offset?: number; binding?: string },
): TaskShareReadRequest {
  return { kind: "attachment", requestId: randomUUID(), shareId, scope, attachmentId, ...range };
}

export class TaskShareRelay {
  private readonly pending = new Map<string, PendingRead>();

  constructor(
    private readonly deps: {
      /** Sends a validated read request to the window; false when it is gone. */
      send(windowId: number, request: TaskShareReadRequest): boolean;
      timeoutMs?: number;
    },
  ) {}

  request(windowId: number, request: TaskShareReadRequest): Promise<TaskShareReadResult> {
    if (this.pending.size >= 32) {
      return Promise.resolve({ requestId: request.requestId, outcome: "failed" });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        resolve({
          requestId: request.requestId,
          outcome: "unavailable",
          message: "The task window did not answer.",
        });
      }, this.deps.timeoutMs ?? TASK_SHARE_READ_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(request.requestId, { windowId, timer, resolve });
      try {
        if (!this.deps.send(windowId, request)) {
          this.resolve(windowId, { requestId: request.requestId, outcome: "unavailable" });
        }
      } catch {
        this.resolve(windowId, { requestId: request.requestId, outcome: "unavailable" });
      }
    });
  }

  /** The window's validated answer; late or foreign-window answers are ignored. */
  resolve(windowId: number, result: TaskShareReadResult): void {
    const pending = this.pending.get(result.requestId);
    if (!pending || pending.windowId !== windowId) return;
    this.pending.delete(result.requestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }

  /** A closed window fails its own pending reads. */
  forgetWindow(windowId: number): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.windowId !== windowId) continue;
      this.pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ requestId, outcome: "unavailable", message: "The task window closed." });
    }
  }

  shutdown(): void {
    for (const [requestId, pending] of this.pending) {
      this.pending.delete(requestId);
      clearTimeout(pending.timer);
      pending.resolve({ requestId, outcome: "unavailable", message: "Sharing stopped." });
    }
  }
}
