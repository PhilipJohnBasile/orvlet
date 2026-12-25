// Stateless pages derived from the existing Host projection. No retained history or path authority.
import type { ConversationSnapshot, ConversationRow } from "./orvlet-protocol-v4/index.js";
import type { TaskShareCursor, TaskShareSnapshot, TaskShareAttachment } from "./taskShare.js";
import { redactSecretText } from "./secret-text-redaction.js";

const TEXT = 8_000;
export const TASK_SHARE_ATTACHMENT_PAGE_SIZE = 20;
const line = (text: string, max: number) => redactSecretText(text).replace(/\s+/gu, " ").trim().slice(0, max);

export function storedTaskShareRef(ref: string, taskId: string): boolean {
  const match = /^orvlet-artifact:\/\/([^/]+)\/([A-Za-z0-9_-]+)$/u.exec(ref);
  return Boolean(match && match[1] === encodeURIComponent(taskId));
}

/** Owner-discovered availability and provenance for one advertised attachment id. */
export interface TaskShareResolvedAttachmentInfo {
  available: boolean;
  bytes?: number;
  provenance?: TaskShareAttachment["provenance"];
  prepared?: boolean;
}
export type TaskShareResolvedAttachments = ReadonlyMap<string, TaskShareResolvedAttachmentInfo>;

export function projectTaskShareHistory(
  snapshot: ConversationSnapshot, epoch: string, cursor?: TaskShareCursor,
  resolvedAttachments?: TaskShareResolvedAttachments,
): TaskShareSnapshot {
  const all = snapshot.rows.window;
  const upperRowId = all.at(-1)?.rowId ?? 0;
  if (cursor && (cursor.epoch !== epoch || cursor.revision !== snapshot.revision || cursor.seq !== snapshot.seq || cursor.upperRowId !== upperRowId)) {
    throw new Error("Task changed. Restart the read-only transcript.");
  }
  // Private-turn exclusion uses the full authoritative projection, including turns across pages.
  const visible = (row: ConversationRow) => !row.privateShell && !all.some(
    (user) => user.kind === "userInput" && user.privateShell && user.turnId === row.turnId,
  ) && ((row.kind === "userInput" && row.origin === "realUser") || row.kind === "assistantText" || row.kind === "toolCall");
  const row = cursor ? all.find((r) => r.rowId === cursor.rowId && visible(r)) : all.find(visible);
  if (cursor && !row) throw new Error("Transcript cursor is no longer valid.");
  const page: TaskShareSnapshot = {
    taskId: snapshot.sessionId, title: line(snapshot.meta.title || "Task", 200) || "Task",
    takenAt: Date.now(), items: [], attachments: [], olderItemsOmitted: false, nextCursor: null,
  };
  if (!row) return page;
  const current = cursor ?? { epoch, revision: snapshot.revision, seq: snapshot.seq, upperRowId, rowId: row.rowId, textOffset: 0, attachmentOffset: 0 };
  page.cursor = current;
  let text = "";
  if (row.kind === "userInput") text = redactSecretText(row.epilogueStart === undefined ? row.text : row.text.slice(0, row.epilogueStart));
  if (row.kind === "assistantText") text = redactSecretText(row.text);
  if (current.textOffset > text.length) throw new Error("Invalid transcript text offset.");
  let segmentEnd = Math.min(text.length, current.textOffset + TEXT);
  if (segmentEnd < text.length && /[\uD800-\uDBFF]/u.test(text[segmentEnd - 1]!) && /[\uDC00-\uDFFF]/u.test(text[segmentEnd]!)) segmentEnd--;
  if ((row.kind === "userInput" || row.kind === "assistantText") && (current.textOffset < text.length || current.textOffset === 0)) {
    const body = { id: row.rowId, text: text.slice(current.textOffset, segmentEnd), at: row.createdAt };
    page.items.push(row.kind === "userInput" ? { kind: "user", ...body } : { kind: "assistant", ...body, streaming: row.state === "streaming" });
  }
  if (row.kind === "toolCall" && current.textOffset === 0) {
    const status = { inputStreaming: "running", running: "running", pendingApproval: "waiting", success: "done", error: "failed", cancelled: "cancelled" } as const;
    const input = row.input && typeof row.input === "object" ? row.input as Record<string, unknown> : {};
    const subject = ["command", "file_path", "filePath", "path", "url", "pattern", "query", "description"].map((key) => input[key]).find((v): v is string => typeof v === "string" && v.length > 0);
    page.items.push({ kind: "tool", id: row.rowId, tool: line(row.toolName, 200), at: row.createdAt, status: status[row.status], ...(subject ? { subject: line(subject, 300) } : {}) });
  }
  const source = row.kind === "userInput" ? row.attachments ?? [] : [];
  if (current.attachmentOffset > source.length) throw new Error("Invalid attachment offset.");
  const end = Math.min(source.length, current.attachmentOffset + TASK_SHARE_ATTACHMENT_PAGE_SIZE);
  for (let index = current.attachmentOffset; index < end; index++) {
    const a = source[index]!;
    if (!row.entityId) continue;
    const id = `r${row.rowId}-${index}`;
    const resolved = resolvedAttachments?.get(id);
    const fileName = line(a.fileName.split(/[\\/]/u).at(-1) || "attachment", 200);
    const mime = line(a.mime, 200) || "application/octet-stream";
    const knownBytes = Number.isSafeInteger(a.bytes) && a.bytes >= 0 ? a.bytes : undefined;
    if (resolved?.available === false) {
      const bytes = resolved.bytes ?? knownBytes;
      page.attachments.push({ id, fileName, mime, ...(bytes === undefined ? {} : { bytes }), available: false });
      continue;
    }
    if (!storedTaskShareRef(a.previewRef ?? a.ref, snapshot.sessionId)) continue;
    const bytes = resolved?.bytes ?? knownBytes;
    if (bytes === undefined) continue;
    page.attachments.push({
      id, fileName, mime, bytes,
      ...(resolved?.provenance ? { provenance: resolved.provenance } : {}),
      ...(resolved?.prepared ? { prepared: true } : {}),
    });
  }
  const textOffset = segmentEnd;
  if (textOffset < text.length || end < source.length) page.nextCursor = { ...current, textOffset, attachmentOffset: end };
  else {
    const next = all.find((r) => r.rowId > row.rowId && r.rowId <= current.upperRowId && visible(r));
    if (next) page.nextCursor = { ...current, rowId: next.rowId, textOffset: 0, attachmentOffset: 0 };
  }
  return page;
}
