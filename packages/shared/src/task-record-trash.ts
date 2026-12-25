// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Recoverable chat deletes (specs/recoverable-deletes.md): the request the renderer sends Main to save a deleted
// chat as a task bundle file in the OS Trash, and the file name rules. Runtime-validated on both sides.
import { z } from "zod";

export const TASK_RECORD_TRASH_MAX_CHARS = 64 * 1024 * 1024;
export const TASK_RECORD_FILE_SUFFIX = ".orvlet-task.json";
const FILE_NAME_MAX_CHARS = 120;

export const trashTaskRecordRequestSchema = z
  .object({
    fileName: z.string().trim().min(1).max(FILE_NAME_MAX_CHARS + TASK_RECORD_FILE_SUFFIX.length),
    text: z.string().min(2).max(TASK_RECORD_TRASH_MAX_CHARS),
  })
  .strict();
export type TrashTaskRecordRequest = z.infer<typeof trashTaskRecordRequestSchema>;

export const trashTaskRecordResultSchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), message: z.string().max(500) }).strict(),
]);
export type TrashTaskRecordResult = z.infer<typeof trashTaskRecordResultSchema>;

/** `<title> (Orvlet chat).orvlet-task.json` with path separators, control characters and leading dots removed. */
export function taskRecordFileName(title: string): string {
  const cleaned = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^\.+/u, "")
    .slice(0, FILE_NAME_MAX_CHARS - " (Orvlet chat)".length)
    .trim();
  return `${cleaned || "Untitled"} (Orvlet chat)${TASK_RECORD_FILE_SUFFIX}`;
}
