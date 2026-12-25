import type { DatabaseSync } from "node:sqlite";
import { PRIVATE_COMPOSER_MESSAGE_SOURCES, selectConversationBranch } from "@orvlet/shared";
import { STORAGE_GUARD_SCOPE } from "@orvlet/shared/storage-encryption";
import { z } from "zod";

const id = z.string().min(1);
const rewind = z.object({
  kind: z.literal("conversation_rewind").optional(),
  messageID: id.optional(),
  targetMessageID: id.optional(),
  createdMessageID: id.optional(),
  branchCutAfterMessageID: id.optional(),
  keptMessageIDs: z.array(id).optional(),
});

export function activeColdRows<T extends { id: string }>(rows: T[], raw: string | null): T[] {
  if (raw === null) return rows;
  const branch = rewind.parse(JSON.parse(raw));
  const ids = new Set(rows.map((row) => row.id));
  const expected = [
    branch.messageID,
    branch.targetMessageID,
    branch.branchCutAfterMessageID,
    branch.createdMessageID,
    ...(branch.keptMessageIDs ?? []),
  ];
  if (expected.some((key) => key !== undefined && !ids.has(key)))
    throw new Error("Missing branch reference.");
  if (!branch.targetMessageID) {
    if (
      !branch.messageID ||
      branch.kind ||
      branch.createdMessageID ||
      branch.branchCutAfterMessageID ||
      branch.keptMessageIDs
    ) {
      throw new Error("Invalid branch metadata.");
    }
    return rows.slice(
      0,
      rows.findIndex((row) => row.id === branch.messageID),
    );
  }
  const active = selectConversationBranch(
    rows.map((info) => ({ info })),
    {
      rewindTargetMessageId: branch.targetMessageID,
      rewindCreatedMessageId: branch.createdMessageID,
      rewindKeptMessageIds: branch.keptMessageIDs,
      branchCutAfterMessageId: branch.branchCutAfterMessageID,
    },
  ).map((message) => message.info);
  if (new Set(active.map((row) => row.id)).size !== active.length)
    throw new Error("Invalid branch history.");
  return active;
}

export function privateHistoryData(data: Record<string, unknown>): boolean {
  for (const entry of [data, data.semantics, data.metadata]) {
    if (entry === undefined || entry === null) continue;
    if (typeof entry !== "object" || Array.isArray(entry)) return true;
    const fields = entry as Record<string, unknown>;
    if (
      fields.hidden ||
      fields.isMeta ||
      fields.private ||
      fields.sensitive ||
      fields.synthetic ||
      fields.ignored ||
      fields.providerVisibility === "hidden" ||
      fields.transcriptVisibility === "hidden" ||
      fields.visibility === "model-only" ||
      fields.visibility === "internal" ||
      fields.visibility === "hidden" ||
      fields.kind === "system_reminder" ||
      fields.kind === "todo_reminder" ||
      (typeof fields.source === "string" && PRIVATE_COMPOSER_MESSAGE_SOURCES.has(fields.source))
    )
      return true;
  }
  return false;
}

export function requireScanBudget(db: DatabaseSync, sessionId: string): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='local_setting'").get()) {
    const guard = STORAGE_GUARD_SCOPE;
    const locked = db
      .prepare(
        "SELECT 1 FROM local_setting WHERE scope=? AND scope_id=? AND namespace=? AND key='mode' AND value!='plaintext'",
      )
      .get(guard.scope, guard.scopeId, guard.namespace);
    if (locked) throw new Error("Protected storage.");
  }
  let budget = 32 * 1024 * 1024;
  for (const table of ["message", "part"]) {
    const result = db
      .prepare(
        "SELECT count(*) AS n, coalesce(sum(length(CAST(data AS BLOB))),0) AS bytes FROM " +
          table +
          " WHERE session_id=?",
      )
      .get(sessionId) as { n: number; bytes: number };
    budget -= result.bytes;
    if (result.n > 100_000 || budget < 0) throw new Error("Session scan limit exceeded.");
  }
}
