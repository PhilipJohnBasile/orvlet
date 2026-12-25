import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  SESSION_ENTRY_MODEL_SELECTION,
  type SessionEntryInfo,
  type SessionEntryType,
  type SessionId,
} from "@orvlet/contracts";
import { decodeSessionEntryRow } from "../codecs.js";
import { encodeJson } from "../json.js";
import { sealContent } from "../content-cipher.js";
import type { SessionEntryRow } from "../rows.js";
import { touchSession } from "./sessions.js";

export function saveSessionEntry(db: DatabaseSync, input: SessionEntryInfo): void {
  const isModelSelection = input.type === SESSION_ENTRY_MODEL_SELECTION;
  // The old version reads data with flat identity; the new version port is logical selection; packaging is only for the storage adapter.
  // undefined and already-forked null are both written as explicit empty values to prevent re-importing into the old fields.
  const encoded = encodeJson(
    isModelSelection ? { modelSelection: input.data ?? null } : input.data,
  );
  if (!encoded) {
    throw new Error("Session entry data must be JSON-serializable");
  }

  db.prepare(
    `
      insert into session_entry (id, session_id, type, time_created, time_updated, data)
      values (?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        session_id = excluded.session_id,
        type = excluded.type,
        time_updated = excluded.time_updated,
        data = case
          when ? and session_entry.type = excluded.type
            and session_entry.session_id = excluded.session_id
            and json_valid(session_entry.data) and json_valid(excluded.data)
          then (case when json_type(session_entry.data) = 'object'
            then json_set(session_entry.data, '$.modelSelection', json_extract(excluded.data, '$.modelSelection'))
            else excluded.data end)
          else excluded.data
        end
      `,
  ).run(
    input.id,
    input.sessionID,
    input.type,
    input.time.created,
    input.time.updated,
    sealContent(db, "session_entry", "data", [input.id], encoded),
    Number(isModelSelection),
  );
  if (input.touchSession !== false) {
    touchSession(db, input.sessionID, input.time.updated);
  }
}

export function sessionEntries(
  db: DatabaseSync,
  input: { sessionID: SessionId; type?: SessionEntryType | string },
): SessionEntryInfo[] {
  const rows = input.type
    ? db
        .prepare(
          `
          select * from session_entry
          where session_id = ? and type = ?
          order by time_created, rowid
          `,
        )
        .all(input.sessionID, input.type)
    : db
        .prepare(
          `
          select * from session_entry
          where session_id = ?
          order by time_created, rowid
          `,
        )
        .all(input.sessionID);

  return (rows as unknown as SessionEntryRow[]).map(decodeSessionEntryRow);
}


/** One synchronous transaction: owner predicate, immutable duplicate comparison and append. */
export function appendSessionEntryOnce(db: DatabaseSync, input: {
  entry: SessionEntryInfo; expectedDirectory: string; expectedWorkspaceKey: string; expectedBranchGeneration: number;
}): boolean {
  const entry = input.entry;
  const encoded = encodeJson(entry.data);
  if (!encoded) throw new Error("Session entry data must be JSON-serializable.");
  db.exec("begin immediate");
  try {
    const owner = db.prepare(`select id from session where id = ? and directory = ?
      and coalesce(nullif(trim(workspace_id), ''), directory) = ?
      and coalesce(json_extract(revert, '$.branchGeneration'), 0) = ?`).get(
      entry.sessionID, input.expectedDirectory, input.expectedWorkspaceKey, input.expectedBranchGeneration,
    );
    if (!owner) throw new Error("The repair task workspace changed before its receipt was saved.");
    const previous = db.prepare("select * from session_entry where id = ?").get(entry.id) as unknown as SessionEntryRow | undefined;
    if (previous) {
      const decoded = decodeSessionEntryRow(previous);
      if (decoded.sessionID !== entry.sessionID || decoded.type !== entry.type ||
          decoded.time.created !== entry.time.created || decoded.time.updated !== entry.time.updated ||
          !isDeepStrictEqual(decoded.data, entry.data)) {
        throw new Error("A different fact already uses this repair receipt identity.");
      }
      db.exec("commit");
      return false;
    }
    db.prepare(`insert into session_entry (id, session_id, type, time_created, time_updated, data)
      values (?, ?, ?, ?, ?, ?)`).run(
      entry.id, entry.sessionID, entry.type, entry.time.created, entry.time.updated,
      sealContent(db, "session_entry", "data", [entry.id], encoded),
    );
    if (entry.touchSession !== false) touchSession(db, entry.sessionID, entry.time.updated);
    db.exec("commit");
    return true;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}
