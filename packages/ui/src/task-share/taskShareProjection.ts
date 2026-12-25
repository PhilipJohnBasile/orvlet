// What a read-only task link shows (specs/task-share-read-only-link-row3152.md, "What a reader
// receives"). Pure: built from the task's live conversation snapshot with the remote control
// projection, then redacted with the conversation export redaction. Pending approvals and questions
// are never carried, and attachment descriptors have no path or reference to the local file.
import {
  REMOTE_CONTROL_MAX_SUBJECT_CHARS,
  REMOTE_CONTROL_MAX_TEXT_CHARS,
  REMOTE_CONTROL_MAX_TITLE_CHARS,
  TASK_SHARE_MAX_ATTACHMENTS,
  TASK_SHARE_MAX_ATTACHMENT_BYTES,
  TASK_SHARE_MAX_FILE_NAME_CHARS,
  TASK_SHARE_MAX_ROWS,
  withoutPrivateShellRows,
  type RemoteConversationItem,
  type TaskShareAttachment,
  type TaskShareSnapshot,
} from "@orvlet/shared";
import type { AttachmentRef, ConversationSnapshot, UserInputRow } from "@orvlet/shared/orvlet-protocol-v4";
import { redactExportText } from "@/lib/conversationExport.js";
import { projectRemoteTaskDetail } from "@/remote-control/remoteControlProjection.js";

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function redactItem(item: RemoteConversationItem): RemoteConversationItem {
  if (item.kind === "tool") {
    const subject = item.subject
      ? clip(oneLine(redactExportText(item.subject)), REMOTE_CONTROL_MAX_SUBJECT_CHARS)
      : "";
    return {
      kind: "tool",
      id: item.id,
      tool: clip(oneLine(redactExportText(item.tool)), REMOTE_CONTROL_MAX_TITLE_CHARS),
      ...(subject ? { subject } : {}),
      status: item.status,
      at: item.at,
    };
  }
  return { ...item, text: clip(redactExportText(item.text), REMOTE_CONTROL_MAX_TEXT_CHARS) };
}

/** A file name safe to show and download: redacted, no control characters and no path. */
export function taskShareFileName(fileName: string): string {
  const base = fileName.split(/[\\/]/u).pop() ?? fileName;
  const cleaned = oneLine(redactExportText(base))
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim();
  return clip(cleaned || "attachment", TASK_SHARE_MAX_FILE_NAME_CHARS);
}

/** Only opaque stored artifacts for this exact task may enter the download path. */
function isStoredTaskAttachment(ref: string, taskId: string): boolean {
  const match = /^orvlet-artifact:\/\/([^/]+)\/([A-Za-z0-9_-]+)$/u.exec(ref);
  if (!match?.[1]) return false;
  try {
    return decodeURIComponent(match[1]) === taskId && encodeURIComponent(taskId) === match[1];
  } catch {
    return false;
  }
}

function storedRefOf(attachment: AttachmentRef, taskId: string): string | null {
  return [attachment.ref, attachment.previewRef].find((ref) => ref && isStoredTaskAttachment(ref, taskId)) ?? null;
}

/** Every attachment of the task's own user messages, newest rows first, bounded. */
export function taskShareAttachments(snapshot: ConversationSnapshot): TaskShareAttachment[] {
  const attachments: TaskShareAttachment[] = [];
  const seen = new Set<string>();
  for (const row of [...withoutPrivateShellRows(snapshot.rows.window)].reverse()) {
    if (row.kind !== "userInput") continue;
    for (const [index, attachment] of (row.attachments ?? []).entries()) {
      const ref = storedRefOf(attachment, snapshot.sessionId);
      if (!row.entityId || !ref || seen.has(ref)) continue;
      seen.add(ref);
      if (attachment.bytes < 0 || attachment.bytes > TASK_SHARE_MAX_ATTACHMENT_BYTES) continue;
      attachments.push({
        id: `r${row.rowId}-${index}`,
        fileName: taskShareFileName(attachment.fileName),
        mime: oneLine(attachment.mime).slice(0, 200) || "application/octet-stream",
        bytes: attachment.bytes,
      });
      if (attachments.length >= TASK_SHARE_MAX_ATTACHMENTS) return attachments;
    }
  }
  return attachments;
}

export interface TaskShareResolvedAttachment {
  ref: string;
  attachmentIndex: number;
  target?: { rowId: number; entityId: string };
  fileName: string;
  mime: string;
  bytes: number;
}

/**
 * Resolves an attachment id against the current snapshot. A row or index that no longer exists
 * resolves to null, so a projection change ends access to the old id at once.
 */
export function resolveTaskShareAttachment(
  snapshot: ConversationSnapshot,
  attachmentId: string,
): TaskShareResolvedAttachment | null {
  const match = /^r([0-9]{1,12})-([0-9]{1,4})$/u.exec(attachmentId);
  if (!match?.[1] || !match[2]) return null;
  const rowId = Number(match[1]);
  const index = Number(match[2]);
  const row = withoutPrivateShellRows(snapshot.rows.window).find(
    (candidate): candidate is UserInputRow =>
      candidate.kind === "userInput" && candidate.rowId === rowId,
  );
  if (!row) return null;
  const attachment = row.attachments?.[index];
  if (!attachment?.ref || !taskShareAttachments(snapshot).some((item) => item.id === attachmentId)) return null;
  return {
    ref: storedRefOf(attachment, snapshot.sessionId)!,
    attachmentIndex: index,
    ...(row.entityId ? { target: { rowId: row.rowId, entityId: row.entityId } } : {}),
    fileName: taskShareFileName(attachment.fileName),
    mime: oneLine(attachment.mime).slice(0, 200) || "application/octet-stream",
    bytes: attachment.bytes,
  };
}

export function projectTaskShareSnapshot(
  snapshot: ConversationSnapshot,
  title: string,
  now: number,
): TaskShareSnapshot {
  // The remote projection leaves private `!!` turns out by default and carries no interaction id;
  // we drop `pending` entirely, so the link has no approval or question surface at all.
  const detail = projectRemoteTaskDetail(snapshot, title, () => "Request");
  return {
    taskId: snapshot.sessionId,
    title: clip(oneLine(redactExportText(detail.title)), REMOTE_CONTROL_MAX_TITLE_CHARS) || "Task",
    takenAt: now,
    items: detail.items.map(redactItem).slice(-TASK_SHARE_MAX_ROWS),
    olderItemsOmitted: detail.olderItemsOmitted,
    attachments: taskShareAttachments(snapshot),
  };
}
