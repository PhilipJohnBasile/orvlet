import { normalize } from "node:path";
import { createMessageId, createPartId, type SessionId, type MessageInfo, type MessageWithParts, type SessionStorePort } from "@orvlet/contracts";
import { parseTaskBundle } from "@orvlet/shared/task-bundle";
import { taskBundleToImportMessages } from "@orvlet/shared/task-bundle-import";
import { withStore, type StoreOptions } from "./cli-task-store.js";
import { cursorEntryRevision, readCursorImportProvenance } from "./cursor-import-provenance.js";

export interface CursorImportRefreshInput {
  sessionId: string;
  directory: string;
  owner: string;
  readSource(composerId: string): Promise<unknown>;
}

/** The caller reads only the explicitly recorded source through its read-only local adapter. */
export async function refreshOrvletCursorImport(
  options: StoreOptions & CursorImportRefreshInput,
): Promise<"snapshot" | "unchanged" | "refreshed"> {
  return await withStore(options, (store) => refreshCursorImportInStore(store, options));
}

/**
 * The same refresh on a session store the caller already owns (the protocol agent's own store, used
 * on desktop resume). Throws when the refresh must be refused; the saved task is then untouched.
 */
export async function refreshCursorImportInStore(
  store: SessionStorePort,
  options: CursorImportRefreshInput,
): Promise<"snapshot" | "unchanged" | "refreshed"> {
  {
    const sessionID = options.sessionId as SessionId;
    const session = await store.getSession(sessionID);
    if (!session) throw new Error("The imported task is unavailable.");
    const expectedMessages = await store.messages({ sessionID });
    const first = expectedMessages[0]?.info;
    const raw = first?.metadata?.cursorImport;
    if (raw === undefined) return "snapshot";
    const provenance = readCursorImportProvenance(raw);
    if (!provenance || session.workspaceID?.trim() || session.directory !== options.directory ||
        provenance.directory !== normalize(options.directory) || provenance.owner !== normalize(options.owner)) {
      throw new Error("Imported source ownership does not match this local task.");
    }
    if (!store.commitTaskImportRefresh) throw new Error("This session store cannot refresh imports atomically.");
    const parsed = parseTaskBundle(await options.readSource(provenance.composerId));
    if (!parsed.ok || parsed.bundle.source.kind !== "cursor") throw new Error("The selected Cursor source is invalid or unavailable.");
    const entries = parsed.bundle.entries;
    const revision = cursorEntryRevision(entries);
    if (revision === provenance.revision) return "unchanged";
    if (entries.length < provenance.count || cursorEntryRevision(entries.slice(0, provenance.count)) !== provenance.revision) {
      throw new Error("Earlier Cursor history changed. The saved task was preserved; review the source before importing it again.");
    }
    const converted = taskBundleToImportMessages({ ...parsed.bundle, entries: entries.slice(provenance.count) },
      { fileName: "Selected Cursor conversation refresh", importedAt: new Date() });
    const messages: MessageWithParts[] = [];
    const base = Math.max(0, ...expectedMessages.map((m) => m.info.time.created));
    let lastUser = [...expectedMessages].reverse().find((m) => m.info.role === "user")?.info.id;
    if (!first || !lastUser) throw new Error("Imported task provenance is incomplete.");
    // The original leading notice already marks imported history as inert.
    for (const [index, message] of converted.messages.slice(1).entries()) {
      const id = createMessageId(`${sessionID}_cursor_${revision}_${index}`);
      const at = base + index + 1;
      const metadata = { migrationSource: "taskBundle", cursorRevision: revision };
      let info: MessageInfo;
      if (message.role === "user") {
        lastUser = id;
        info = { id, sessionID, role: "user", agent: "orvlet-agent", time: { created: at }, metadata };
      } else {
        info = { id, sessionID, role: "assistant", parentID: lastUser, agent: "orvlet-agent", mode: "build",
          path: { cwd: options.directory, root: options.directory }, time: { created: at, completed: at },
          cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop", metadata };
      }
      messages.push({ info, parts: [{ id: createPartId(`${id}_text`), messageID: id, sessionID,
        type: "text", text: message.content, time: { start: at, end: at }, metadata }] });
    }
    await store.commitTaskImportRefresh({ sessionID, directory: options.directory, expectedMessages, messages,
      provenance: { ...first, metadata: { ...first.metadata, cursorImport: { ...provenance, revision, count: entries.length } } } });
    return "refreshed";
  }
}
