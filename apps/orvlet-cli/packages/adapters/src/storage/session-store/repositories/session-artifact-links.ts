// Stored files a fork still links after its parent is deleted (specs/task-history-deletion.md, "Forks").
// A fork's messages were copied from its parent, so their tool outputs, attachments and artifacts
// still point at `orvlet-artifact://<parent session>/<artifact id>`.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { openContent } from "../content-cipher.js";

const ARTIFACT_URI = /orvlet-artifact:\/\/([^/"'\s)\]\\]+)\/([^/"'\s)\]\\?#]+)/gu;
const SCAN_BATCH = 500;

export interface LinkedArtifact {
  sessionId: string;
  artifactId: string;
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Every `orvlet-artifact://<one of sessionIds>/<id>` that a session outside `sessionIds` links in its
 * parts or entries. Sealed rows are opened with the registered storage key; a row that cannot be
 * opened throws, so the caller keeps the files rather than guessing.
 */
export function listLinkedArtifacts(db: DatabaseSync, sessionIds: readonly string[]): LinkedArtifact[] {
  if (sessionIds.length === 0) return [];
  const owned = new Set(sessionIds);
  const args = sessionIds as SQLInputValue[];
  const inList = sessionIds.map(() => "?").join(",");
  const found = new Map<string, LinkedArtifact>();
  for (const table of ["part", "session_entry"] as const) {
    let after = "";
    for (;;) {
      const rows = db.prepare(`select id, data from ${table}
        where session_id not in (${inList}) and id > ?
          and (instr(data, 'orvlet-artifact://') > 0 or substr(data, 1, 6) = 'orvenc')
        order by id limit ${SCAN_BATCH}`).all(...args, after) as Array<{ id: string; data: string }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        after = String(row.id);
        const text = openContent(table, "data", [String(row.id)], String(row.data));
        for (const match of text.matchAll(ARTIFACT_URI)) {
          const sessionId = decodeSegment(match[1]!);
          if (!owned.has(sessionId)) continue;
          const artifactId = decodeSegment(match[2]!);
          found.set(`${sessionId}\0${artifactId}`, { sessionId, artifactId });
        }
      }
    }
  }
  return [...found.values()];
}
