// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Recoverable chat deletes (specs/recoverable-deletes.md): writes the task bundle text the renderer sends to a
// private file Main names itself and moves that file to the OS Trash. Never a permanent delete: when the move
// fails the staging file is removed and the caller is told, so the chat is not deleted.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TASK_RECORD_FILE_SUFFIX,
  trashTaskRecordRequestSchema,
  type TrashTaskRecordResult,
} from "@orvlet/shared/task-record-trash";

export interface TaskRecordTrashDeps {
  /** Folder for the private staging directory (the app's temp folder). */
  tempRoot: () => string;
  /** `shell.trashItem`: moves the file to the Trash and rejects when it cannot. */
  trashItem: (path: string) => Promise<void>;
}

export async function trashTaskRecord(payload: unknown, deps: TaskRecordTrashDeps): Promise<TrashTaskRecordResult> {
  const parsed = trashTaskRecordRequestSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, message: "The chat record was not valid." };
  const { fileName, text } = parsed.data;
  // Main chooses the folder; the renderer's name is only the last path segment and always ends with the suffix.
  const safeName = fileName.replace(/[/\\]/gu, "_");
  if (!safeName.endsWith(TASK_RECORD_FILE_SUFFIX) || safeName.startsWith(".")) {
    return { ok: false, message: "The chat record name was not valid." };
  }
  let folder: string | null = null;
  try {
    folder = await mkdtemp(join(deps.tempRoot(), "orvlet-trash-"));
    const file = join(folder, safeName);
    await writeFile(file, text, { encoding: "utf8", mode: 0o600 });
    await deps.trashItem(file);
    // The Trash now holds the file; the staging folder is empty.
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    return { ok: true };
  } catch (error) {
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, message: error instanceof Error ? error.message.slice(0, 300) : "The Trash did not accept the file." };
  }
}
