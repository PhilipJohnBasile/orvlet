// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Recoverable chat deletes (specs/recoverable-deletes.md). By default deleting a chat first saves it as a task
// bundle file in the OS Trash and only then removes it from Orvlet; if the move fails the chat is left exactly as
// it was. With secure wipe on (or where the platform has no Trash) the chat is wiped with no Trash copy.
import type { IOrvletAgentService, OrvletAgentSessionTarget } from "@orvlet/services";
import { taskRecordFileName, type IPlatformService } from "@orvlet/shared";
import { acquireWorkspaceConnection } from "@/v4/workspaceConnectionRegistry.js";
import { buildTaskBundleFromRows } from "@/lib/taskBundleExport.js";
import { beginTaskDeletion, endTaskDeletion, taskDeletionKey } from "@/lib/taskDeletionGuard.js";
import { logger } from "@/logger.js";

export type DeleteMode = "trash" | "wipe";

export interface TaskDeleteTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskId: string;
}

/** Which way a delete goes: the Trash unless secure wipe is on or this platform has no Trash. */
export function resolveDeleteMode(secureWipe: boolean, platform: Pick<IPlatformService, "trashTaskRecord"> | null | undefined): DeleteMode {
  return !secureWipe && typeof platform?.trashTaskRecord === "function" ? "trash" : "wipe";
}

const ROWS_READ_TIMEOUT_MS = 20_000;

/** Reads every row of a task through the workspace's own connection, without opening the task in a pane. */
export async function readTaskRowsForRecord(
  agentService: IOrvletAgentService,
  target: TaskDeleteTarget,
  timeoutMs = ROWS_READ_TIMEOUT_MS,
) {
  const scope = {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
    ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
  };
  const connection = acquireWorkspaceConnection(scope, agentService);
  connection.activateRemoteService();
  const lease = connection.layer.acquire(target.taskId);
  try {
    const startedAt = Date.now();
    while (!lease.store.getState().snapshot) {
      if (Date.now() - startedAt > timeoutMs) return null;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await lease.store.readAllRowsForExport();
  } finally {
    lease.release();
    connection.release();
  }
}

export type RecoverableDeleteResult = { ok: true; mode: DeleteMode } | { ok: false; message: string };

export interface RecoverableDeleteInput {
  target: TaskDeleteTarget;
  title: string;
  mode: DeleteMode;
  platform: Pick<IPlatformService, "trashTaskRecord"> | null | undefined;
  agentService: IOrvletAgentService | undefined;
  /** Removes the task from Orvlet (the existing delete). Runs only after the Trash holds the record. */
  deleteTask: () => Promise<void>;
  /** Test seam: the rows of the task. */
  readRows?: () => Promise<Awaited<ReturnType<typeof readTaskRowsForRecord>>>;
  now?: () => Date;
}

export async function deleteTaskRecoverably(input: RecoverableDeleteInput): Promise<RecoverableDeleteResult> {
  if (input.mode === "wipe") {
    await input.deleteTask();
    return { ok: true, mode: "wipe" };
  }
  const key = taskDeletionKey(input.target);
  // The chat takes no input while its record moves to the Trash.
  beginTaskDeletion(key);
  try {
    const rows = input.readRows
      ? await input.readRows()
      : input.agentService
        ? await readTaskRowsForRecord(input.agentService, input.target)
        : null;
    if (!rows) return { ok: false, message: "The chat could not be read, so it was not moved to the Trash or deleted." };
    const { text } = buildTaskBundleFromRows(rows, {
      title: input.title.trim() || "Untitled",
      exportedAt: (input.now ?? (() => new Date()))(),
      workspaceRoot: input.target.workspacePath,
    });
    const moved = await input.platform!.trashTaskRecord!({ fileName: taskRecordFileName(input.title), text });
    if (!moved.ok) return { ok: false, message: `The Trash did not take the chat (${moved.message}). It was not deleted.` };
    await input.deleteTask();
    return { ok: true, mode: "trash" };
  } catch (error) {
    logger.warn("[recoverable-delete] the chat was not deleted", { error: String(error) });
    return { ok: false, message: "The chat could not be moved to the Trash, so it was not deleted." };
  } finally {
    endTaskDeletion(key);
  }
}

export type { OrvletAgentSessionTarget };
