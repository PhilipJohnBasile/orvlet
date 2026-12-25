// Row 3141 (specs/task-fan-out-row3141.md): one ordinary task per selected model from the new-task
// composer. The Host that owns the project is the single owner of the batch record.
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  defaultTaskFanOutTitle,
  validateTaskFanOutRequest,
  type ModelSelection,
  type OrvletPromptAttachment,
  type OrvletTaskCreateResult,
  type TaskFanOutAttachment,
  type TaskFanOutEntryRequest,
  type TaskFanOutEntryResult,
  type TaskFanOutRequest,
  type TaskFanOutResult,
  type TraceId,
} from "@orvlet/shared";
import type { GitWorktreeService } from "../git/worktreeService.js";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";
import type { TaskFanOutStore } from "./taskFanOutStore.js";
import type { ITaskFanOutService } from "./taskFanOut.js";

export class TaskFanOutRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskFanOutRequestError";
  }
}

export interface TaskFanOutGitPort {
  repoRoot(workspacePath: string): Promise<string | null>;
}

export type TaskFanOutTaskPort = Pick<IOrvletTaskService, "createTask" | "sendPrompt">;
export type TaskFanOutWorktreePort = Pick<GitWorktreeService, "create"> & Partial<Pick<GitWorktreeService, "reconcileCreation">>;

export interface TaskFanOutServiceOptions {
  store: TaskFanOutStore;
  git: TaskFanOutGitPort;
  worktrees: TaskFanOutWorktreePort;
  tasks: TaskFanOutTaskPort;
  /** Completes a named model (the provider's default reasoning level); throws when unavailable. */
  resolveModel?: (selection: ModelSelection) => Promise<ModelSelection | undefined>;
  now?: () => number;
  logger?: {
    info(message: string, details?: Record<string, unknown>): void;
    warn(message: string, details?: Record<string, unknown>): void;
  };
}

export interface TaskFanOutServiceImpl extends ITaskFanOutService {
  /** Resolves when every record write has finished (tests and shutdown). */
  whenIdle(): Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function worktreeTaskId(batchId: string, entryId: string): string {
  const digest = createHash("sha1").update(entryId).digest("hex").slice(0, 8);
  return `fan-${createHash("sha256").update(batchId).digest("hex").slice(0, 24)}-${digest}`;
}

function inputIdOf(batchId: string, entryId: string): TraceId {
  return `fanout:${batchId}:${entryId}` as TraceId;
}

/** Maps the composer's prepared attachment references to the prompt payload each task receives. */
export function toPromptAttachments(
  attachments: readonly TaskFanOutAttachment[] | undefined,
): OrvletPromptAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined;
  return attachments.map((attachment): OrvletPromptAttachment => {
    const mime = attachment.mime.toLowerCase();
    const common = {
      filename: attachment.fileName,
      mimeType: attachment.mime,
      sizeBytes: attachment.bytes,
      localPath: attachment.ref,
    };
    if (mime.startsWith("image/")) return { kind: "image", ...common };
    if (mime.startsWith("audio/")) return { kind: "audio", ...common };
    if (mime.startsWith("video/")) return { kind: "video", ...common };
    if (mime === "application/pdf") return { kind: "pdf", ...common };
    return { kind: "file", ...common };
  });
}

function deriveStatus(entries: readonly TaskFanOutEntryResult[]): TaskFanOutResult["status"] {
  const created = entries.filter((entry) => entry.status === "created").length;
  if (created === entries.length) return "started";
  if (created > 0) return "partial";
  return "failed";
}

function mergeEntries(
  request: TaskFanOutRequest,
  existing: readonly TaskFanOutEntryResult[],
): TaskFanOutEntryResult[] {
  const byEntry = new Map(existing.map((entry) => [entry.entryId, entry]));
  const requested = request.entries.map(
    (entry): TaskFanOutEntryResult =>
      byEntry.get(entry.entryId) ?? {
        entryId: entry.entryId,
        providerId: entry.modelSelection.providerId,
        modelId: entry.modelSelection.modelId,
        status: "pending",
      },
  );
  const requestedIds = new Set(request.entries.map((entry) => entry.entryId));
  return [...requested, ...existing.filter((entry) => !requestedIds.has(entry.entryId))];
}

async function validateWorkspace(workspacePath: string): Promise<void> {
  if (!isAbsolute(workspacePath)) {
    throw new TaskFanOutRequestError(`The project folder must be an absolute path: ${workspacePath}`);
  }
  const info = await stat(workspacePath).catch(() => null);
  if (!info?.isDirectory()) throw new TaskFanOutRequestError(`The project folder does not exist: ${workspacePath}`);
}

export function createTaskFanOutService(options: TaskFanOutServiceOptions): TaskFanOutServiceImpl {
  const now = options.now ?? Date.now;
  const writes = new Set<Promise<void>>();

  function persist(batch: TaskFanOutResult): Promise<void> {
    const snapshot = structuredClone(batch);
    const write = options.store
      .write(snapshot)
      .finally(() => writes.delete(write));
    writes.add(write);
    return write;
  }

  async function materializeEntry(params: {
    request: TaskFanOutRequest;
    requestEntry: TaskFanOutEntryRequest;
    entry: TaskFanOutEntryResult;
    isGit: boolean;
    title: string;
    checkpoint: () => Promise<void>;
  }): Promise<void> {
    const { request, requestEntry, entry } = params;
    const selection = options.resolveModel
      ? await options.resolveModel(requestEntry.modelSelection)
      : requestEntry.modelSelection;
    if (!selection) throw new Error("The selected model is not available on this Host.");
    entry.providerId = selection.providerId;
    entry.modelId = selection.modelId;

    if (entry.creationPending && !entry.creationOperationId) {
      throw new Error("Creation was interrupted before acknowledgement without an operation receipt; it remains uncertain.");
    }
    if (!entry.creationOperationId && !entry.taskId) {
      entry.creationOperationId = worktreeTaskId(request.batchId, entry.entryId);
      await params.checkpoint();
    }
    if (params.isGit && !entry.worktreePath) {
      const worktreeRequest = {
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        title: `${params.title} - ${selection.modelId}`,
        taskId: worktreeTaskId(request.batchId, entry.entryId),
        creationOperationId: entry.creationOperationId,
        createdBy: "user" as const,
        copyIncludedFiles: true,
        ...(request.baseRef ? { baseRef: request.baseRef } : {}),
      };
      const uncertain = entry.creationPending === "worktree";
      entry.creationPending = "worktree";
      await params.checkpoint();
      const created = uncertain
        ? await options.worktrees.reconcileCreation?.(worktreeRequest)
        : await options.worktrees.create(worktreeRequest);
      if (!created) throw new Error("Worktree creation is uncertain: no complete exact owner receipt was found.");
      entry.worktreePath = created.worktreePath;
      if (created.branch) entry.branch = created.branch;
      delete entry.creationPending;
      await params.checkpoint();
    }

    if (!entry.taskId || entry.creationOperationId) {
      const uncertain = entry.creationPending === "task" || Boolean(entry.taskId);
      entry.creationPending = "task";
      await params.checkpoint();
      const created: OrvletTaskCreateResult = await options.tasks.createTask({
        workspacePath: entry.worktreePath ?? request.workspacePath,
        ...(entry.worktreePath ? {} : request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
        creationOperationId: entry.creationOperationId,
        ...(uncertain ? { reconcileCreationOnly: true } : {}),
        modelSelection: selection,
        mode: request.mode,
        ...(request.permissionProfile ? { permissionProfile: request.permissionProfile } : {}),
        ...(request.agentProfile ? { agentProfile: request.agentProfile } : {}),
      });
      if (entry.taskId && entry.taskId !== created.taskId) throw new Error("Task creation is uncertain: the accepted task id changed.");
      entry.taskId = created.taskId;
      delete entry.creationPending;
      await params.checkpoint();
    }

    const attachments = toPromptAttachments(request.attachments);
    await options.tasks.sendPrompt({
      taskId: entry.taskId,
      ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
      traceId: inputIdOf(request.batchId, entry.entryId),
      messageId: inputIdOf(request.batchId, entry.entryId),
      content: request.prompt,
      ...(request.toolDenylist ? { toolDenylist: request.toolDenylist } : {}),
      ...(attachments ? { attachments } : {}),
      clientMode: "desktop-continuous",
    });
  }

  // One in-flight run per batch id: a double click or a retried UI request cannot materialize the
  // same entry twice.
  const flights = new Map<string, Promise<TaskFanOutResult>>();
  const flightRequests = new Map<string, string>();

  async function run(request: TaskFanOutRequest): Promise<TaskFanOutResult> {
    await validateWorkspace(request.workspacePath);

    const existing = await options.store.read(request.batchId);
    if (
      existing &&
      (existing.workspacePath !== request.workspacePath ||
        (existing.workspaceIdentity ?? "") !== (request.workspaceIdentity ?? ""))
    ) {
      throw new TaskFanOutRequestError("That fan-out id belongs to a different project.");
    }

    if (existing && JSON.stringify(existing.request) !== JSON.stringify(request)) {
      throw new TaskFanOutRequestError("That fan-out id already has a different frozen request.");
    }
    const batch: TaskFanOutResult = existing ?? {
      request: structuredClone(request),
      batchId: request.batchId,
      workspacePath: request.workspacePath,
      ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
      status: "failed",
      createdAt: now(),
      updatedAt: now(),
      entries: [],
    };
    batch.entries = mergeEntries(request, batch.entries);
    batch.status = deriveStatus(batch.entries);
    batch.updatedAt = now();

    await persist(batch);

    // A retry reads the same batch record; every created entry is never materialized twice.
    const isGit = await options.git
      .repoRoot(request.workspacePath)
      .then((root) => root !== null);
    const title = request.title ?? defaultTaskFanOutTitle(request.prompt);

    for (const requestEntry of request.entries) {
      const entry = batch.entries.find((candidate) => candidate.entryId === requestEntry.entryId);
      if (!entry) continue;
      if (entry.status === "created" && entry.taskId) continue;
      try {
        await materializeEntry({ request, requestEntry, entry, isGit, title, checkpoint: () => persist(batch) });
        entry.status = "created";
        delete entry.error;
        options.logger?.info("Fan-out entry started.", {
          batchId: request.batchId,
          entryId: entry.entryId,
          taskId: entry.taskId ?? null,
          worktree: Boolean(entry.worktreePath),
        });
      } catch (error) {
        entry.status = "failed";
        entry.error = errorText(error);
        options.logger?.warn("Fan-out entry failed.", {
          batchId: request.batchId,
          entryId: entry.entryId,

        });
      }
      batch.status = deriveStatus(batch.entries);
      batch.updatedAt = now();
      await persist(batch);
    }

    batch.status = deriveStatus(batch.entries);
    batch.updatedAt = now();
    await persist(batch);
    return structuredClone(batch);
  }

  const service: TaskFanOutServiceImpl = {
    async startFanOut(rawRequest) {
      const validation = validateTaskFanOutRequest(rawRequest);
      if (!validation.ok) throw new TaskFanOutRequestError(validation.message);
      const request = validation.value;
      const inFlight = flights.get(request.batchId);
      if (inFlight) {
        if (flightRequests.get(request.batchId) !== JSON.stringify(request)) {
          throw new TaskFanOutRequestError("That fan-out id already has a different frozen request.");
        }
        return structuredClone(await inFlight);
      }
      const flight = run(request);
      flights.set(request.batchId, flight);
      flightRequests.set(request.batchId, JSON.stringify(request));
      try {
        return structuredClone(await flight);
      } finally {
        flights.delete(request.batchId);
        flightRequests.delete(request.batchId);
      }
    },

    async whenIdle() {
      while (writes.size > 0) await Promise.allSettled([...writes]);
    },
  };

  return service;
}
