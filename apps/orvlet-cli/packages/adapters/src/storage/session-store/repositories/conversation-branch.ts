import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ConversationBranchCommitBundle, SessionEntryInfo } from "@orvlet/contracts";
import { getSession } from "./sessions.js";
import { saveSessionEntry, sessionEntries } from "./session-entries.js";

const types = new Set(["runtime/pipeline_scratchpad", "runtime/checkpoint_restore"]);
const identity = (value: unknown): value is string => typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 200 && !/\p{Cc}/u.test(value);
const row = (entry: SessionEntryInfo) => ({ id: entry.id, sessionID: entry.sessionID, type: entry.type, time: entry.time, data: entry.data });

function assertJson(value: unknown, ancestors = new Set<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (!value || typeof value !== "object" || ancestors.has(value) ||
      (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
      Object.getOwnPropertySymbols(value).length > 0 ||
      Object.values(Object.getOwnPropertyDescriptors(value)).some((descriptor) => descriptor.get || descriptor.set)) throw new Error("Conversation branch state must be finite JSON data.");
  ancestors.add(value);
  for (const item of Array.isArray(value) ? value : Object.values(value)) assertJson(item, ancestors);
  ancestors.delete(value);
}

/** Storage-only atomic compare/write. No await may occur after begin immediate. */
export function commitConversationBranchBundle(db: DatabaseSync, bundle: ConversationBranchCommitBundle): void {
  if (!bundle || !identity(bundle.sessionID) || !Array.isArray(bundle.expectedMessageIds) ||
      !bundle.expectedMessageIds.every(identity) || new Set(bundle.expectedMessageIds).size !== bundle.expectedMessageIds.length ||
      !Array.isArray(bundle.expectedEntrySets) || bundle.expectedEntrySets.length !== 2 ||
      new Set(bundle.expectedEntrySets.map((set) => set?.type)).size !== 2 ||
      !bundle.expectedEntrySets.every((set) => set && types.has(set.type) && Array.isArray(set.entries)) ||
      !Array.isArray(bundle.entries) || bundle.entries.length > 2 ||
      (bundle.legacyAbsentScratchpad === undefined
        ? bundle.entries.filter((entry) => entry?.type === "runtime/pipeline_scratchpad").length !== 1
        : bundle.legacyAbsentScratchpad !== true || bundle.entries.length > 1 ||
          bundle.entries.some(entry => entry?.type !== "runtime/checkpoint_restore") ||
          bundle.expectedEntrySets.find(set => set.type === "runtime/pipeline_scratchpad")?.entries.length !== 0)) {
    throw new Error("The conversation branch bundle is invalid.");
  }
  const revert = bundle.revert;
  const messageIds = new Set(bundle.expectedMessageIds);
  if (!revert || revert.kind !== "conversation_rewind" ||
      !Number.isSafeInteger(revert.branchGeneration) || revert.branchGeneration < 1 ||
      revert.branchGeneration !== (bundle.expectedRevert?.branchGeneration ?? 0) + 1 ||
      revert.branchCutAfterMessageID !== bundle.expectedMessageIds.at(-1) ||
      !messageIds.has(revert.messageID) || (revert.targetMessageID !== undefined && !messageIds.has(revert.targetMessageID)) ||
      !Array.isArray(revert.keptMessageIDs) || new Set(revert.keptMessageIDs).size !== revert.keptMessageIDs.length ||
      !revert.keptMessageIDs.every((id, index, kept) => messageIds.has(id) &&
        (index === 0 || bundle.expectedMessageIds.indexOf(kept[index - 1]!) < bundle.expectedMessageIds.indexOf(id))) ||
      (revert.scope !== undefined && revert.scope !== "conversation" && revert.scope !== "both")) {
    throw new Error("The conversation branch cut is invalid.");
  }
  assertJson(revert);
  if (bundle.expectedRevert !== null) assertJson(bundle.expectedRevert);
  const nextIDs = new Set<string>();
  for (const entry of bundle.entries) {
    if (!entry || !identity(entry.id) || nextIDs.has(entry.id) || entry.sessionID !== bundle.sessionID || !types.has(entry.type) ||
        !entry.time || !Number.isSafeInteger(entry.time.created) || entry.time.created < 0 ||
        !Number.isSafeInteger(entry.time.updated) || entry.time.updated < entry.time.created ||
        entry.data === undefined || entry.data === null) {
      throw new Error("The conversation branch entry is invalid or not session-owned.");
    }
    assertJson(entry.data);
    nextIDs.add(entry.id);
  }
  for (const expected of bundle.expectedEntrySets) {
    if (expected.entries.some((entry) => !entry || entry.sessionID !== bundle.sessionID || entry.type !== expected.type)) {
      throw new Error("The expected conversation branch entries are not session-owned.");
    }
  }
  db.exec("begin immediate");
  try {
    const current = getSession(db, bundle.sessionID);
    if (!current || !isDeepStrictEqual(current.revert ?? null, bundle.expectedRevert)) {
      throw new Error("The conversation branch changed before commit.");
    }
    const persistedIds = db.prepare("select id from message where session_id = ? order by sequence is null, sequence, time_created, rowid")
      .all(bundle.sessionID).map((item) => item.id);
    if (!isDeepStrictEqual(persistedIds, bundle.expectedMessageIds)) throw new Error("The persisted conversation cut changed before commit.");
    for (const expected of bundle.expectedEntrySets) {
      if (!isDeepStrictEqual(sessionEntries(db, {sessionID: bundle.sessionID, type: expected.type}).map(row), expected.entries.map(row))) {
        throw new Error("The conversation branch state changed before commit.");
      }
    }
    for (const entry of bundle.entries) {
      if (db.prepare("select id from session_entry where id = ?").get(entry.id)) throw new Error("An immutable conversation branch entry already exists.");
    }
    db.prepare("update session set revert = ?, time_updated = max(time_updated, ?) where id = ?")
      .run(JSON.stringify(revert), Date.now(), bundle.sessionID);
    for (const entry of bundle.entries) saveSessionEntry(db, entry);
    db.exec("commit");
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}
