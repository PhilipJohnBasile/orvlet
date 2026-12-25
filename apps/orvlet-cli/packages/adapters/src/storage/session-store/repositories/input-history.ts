import type { DatabaseSync } from "node:sqlite";
import type {
  InputHistoryAttachment,
  InputHistoryEntry,
  InputHistoryKind,
  ProjectId,
  SessionId,
} from "@orvlet/contracts";
import { decodeJson, encodeJson } from "../json.js";
import { openContent, sealContent } from "../content-cipher.js";
import type { InputHistoryRow } from "../rows.js";

const INPUT_HISTORY_LIMIT = 100;

export async function recordInputHistory(
  db: DatabaseSync,
  input: {
    projectID: ProjectId;
    sessionID?: SessionId;
    text: string;
    attachments?: InputHistoryAttachment[];
    kind: InputHistoryKind;
    /** `history.maxBytes` (row 1935): trim the oldest prompts beyond this many stored bytes; 0 = no cap. */
    maxBytes?: number;
    time?: { created?: number };
  },
): Promise<InputHistoryEntry | null> {
  const text = input.text.trim();
  if (text.length === 0) return null;
  const attachments = normalizedInputHistoryAttachments(input.attachments);

  const latest = await recallPreviousInputHistory(db, { projectID: input.projectID });
  if (
    latest?.text === text &&
    stableInputHistoryAttachments(latest.attachments) === stableInputHistoryAttachments(attachments)
  ) {
    return null;
  }

  const id = createStorageInputHistoryId();
  const timeCreated = input.time?.created ?? Date.now();

  db.exec("begin immediate");
  try {
    db
      .prepare(
        `
        insert into input_history (id, project_id, session_id, text, attachments, kind, time_created)
        values (?, ?, ?, ?, ?, ?, ?)
        `,
      )
      .run(
        id,
        input.projectID,
        input.sessionID ?? null,
        sealContent(db, "input_history", "text", [id], text),
        sealContent(db, "input_history", "attachments", [id], encodeJson(attachments)),
        input.kind,
        timeCreated,
      );
    db
      .prepare(
        `
        delete from input_history
        where id not in (
          select id from input_history
          order by time_created desc, id desc
          limit ?
        )
        `,
      )
      .run(INPUT_HISTORY_LIMIT);
    if (input.maxBytes && input.maxBytes > 0) trimInputHistoryToBytes(db, input.maxBytes);
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }

  return {
    id,
    projectID: input.projectID,
    sessionID: input.sessionID,
    text,
    ...(attachments ? { attachments } : {}),
    kind: input.kind,
    time: {
      created: timeCreated,
    },
  };
}

/** The stored size of one prompt: its text and its attachment references, in UTF-8 bytes. */
export function inputHistoryEntryBytes(entry: Pick<InputHistoryEntry, "text" | "attachments">): number {
  return Buffer.byteLength(entry.text) + Buffer.byteLength(encodeJson(entry.attachments ?? []) ?? "[]");
}

/**
 * Keeps the newest prompts whose stored size fits `maxBytes` and deletes the older ones. The newest
 * prompt is always kept, even when it alone exceeds the cap. Runs inside the caller's transaction.
 */
function trimInputHistoryToBytes(db: DatabaseSync, maxBytes: number): void {
  const rows = db
    .prepare("select * from input_history order by time_created desc, id desc")
    .all() as unknown as InputHistoryRow[];
  let total = 0;
  const doomed: string[] = [];
  rows.forEach((row, index) => {
    total += inputHistoryEntryBytes(decodeInputHistoryRow(row));
    if (index > 0 && total > maxBytes) doomed.push(row.id);
  });
  const remove = db.prepare("delete from input_history where id = ?");
  for (const id of doomed) remove.run(id);
}

export async function recallPreviousInputHistory(
  db: DatabaseSync,
  input: {
    projectID: ProjectId;
    skip?: number;
  },
): Promise<InputHistoryEntry | null> {
  const skipCount = input.skip ?? 0;
  const row = db
    .prepare(
      `
      select * from input_history
      where project_id = ?
      order by time_created desc, id desc
      limit 1 offset ?
      `,
    )
    .get(input.projectID, skipCount) as InputHistoryRow | undefined;
  return row ? decodeInputHistoryRow(row) : null;
}

/**
 * Read-only search over the stored prompts (at most INPUT_HISTORY_LIMIT rows exist): the current
 * project's matches newest first, then the other projects' (specs/tui-v508-terminal-additions.md).
 * Text is sealed at rest, so matching happens after opening each row.
 */
export async function searchInputHistory(
  db: DatabaseSync,
  input: { projectID: ProjectId; query: string; limit: number },
): Promise<InputHistoryEntry[]> {
  const needle = input.query.trim().toLowerCase();
  const rows = db
    .prepare(
      `
      select * from input_history
      order by case when project_id = ? then 0 else 1 end, time_created desc, id desc
      limit ?
      `,
    )
    .all(input.projectID, INPUT_HISTORY_LIMIT) as unknown as InputHistoryRow[];
  const limit = Math.max(0, Math.min(input.limit, INPUT_HISTORY_LIMIT));
  const result: InputHistoryEntry[] = [];
  for (const row of rows) {
    if (result.length >= limit) break;
    const entry = decodeInputHistoryRow(row);
    if (!needle || entry.text.toLowerCase().includes(needle)) result.push(entry);
  }
  return result;
}

function decodeInputHistoryRow(row: InputHistoryRow): InputHistoryEntry {
  const attachments = normalizedInputHistoryAttachments(
    decodeJson<InputHistoryAttachment[]>(openContent("input_history", "attachments", [row.id], row.attachments)),
  );
  return {
    id: row.id as InputHistoryEntry["id"],
    projectID: row.project_id as ProjectId,
    sessionID: row.session_id ? (row.session_id as SessionId) : undefined,
    text: openContent("input_history", "text", [row.id], row.text),
    ...(attachments ? { attachments } : {}),
    kind: row.kind as InputHistoryKind,
    time: {
      created: row.time_created,
    },
  };
}

function normalizedInputHistoryAttachments(
  attachments: InputHistoryAttachment[] | undefined,
): InputHistoryAttachment[] | undefined {
  const normalized = (attachments ?? [])
    .map((attachment): InputHistoryAttachment | undefined => {
      if (
        attachment.type !== "file" &&
        attachment.type !== "image" &&
        attachment.type !== "pdf" &&
        attachment.type !== "url"
      ) {
        return undefined;
      }
      const path = normalizedOptionalString(attachment.path);
      const content = normalizedAttachmentContent(attachment.content);
      if (!path && !content) return undefined;
      return {
        type: attachment.type,
        ...(path ? { path } : {}),
        ...(content ? { content } : {}),
      };
    })
    .filter((attachment): attachment is InputHistoryAttachment => attachment !== undefined);

  return normalized.length > 0 ? normalized : undefined;
}

function normalizedOptionalString(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizedAttachmentContent(value: string | undefined): string | undefined {
  const normalized = normalizedOptionalString(value);
  if (!normalized) return undefined;
  return normalized.startsWith("data:") ? undefined : normalized;
}

function stableInputHistoryAttachments(attachments: InputHistoryAttachment[] | undefined): string {
  return JSON.stringify(normalizedInputHistoryAttachments(attachments) ?? []);
}

function createStorageInputHistoryId(): InputHistoryEntry["id"] {
  return `input_${Date.now().toString(36)}_${crypto.randomUUID()}` as InputHistoryEntry["id"];
}
