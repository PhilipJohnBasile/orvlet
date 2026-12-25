/**
 * Current ZCode session database reader (specs/conversation-import-wizard.md, "Seventh slice").
 * The layout is the public zai-org/ZCode session store (`apps/zcode-cli/packages/adapters/src/
 * storage/session-store`: `migrations.ts` 0001-0023, `rows.ts`, `codecs.ts`), whose own usage
 * guide says the schema is an implementation detail and that analysis must use a read-only
 * connection or a copy that includes the WAL. So the source database is never opened: its main
 * file and `-wal` file are read once, hashed, written to a private temp folder, and only that
 * copy is opened. The source files are re-hashed afterwards (byte-identity proof), the copy is
 * deleted, and an unrecognized schema refuses the whole store rather than guessing.
 */
import { constants } from "node:fs";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { ZcodeDatabaseSessionRows } from "@orvlet/shared/conversation-import-sources";

// Loaded through require like the other node:sqlite users: the desktop bundler rewrites a static
// `import ... from "node:sqlite"` to the bare "sqlite" package, which breaks app startup.
const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type DatabaseSync = InstanceType<typeof DatabaseSync>;

/** Columns the converter reads; a store without them is not a schema this reader knows. */
const REQUIRED_COLUMNS: Record<"session" | "message" | "part", readonly string[]> = {
  session: ["id", "title", "directory", "parent_id", "time_created", "time_updated"],
  message: ["id", "session_id", "time_created", "data"],
  part: ["id", "message_id", "session_id", "time_created", "data"],
};

export interface ZcodeDatabaseRead {
  /** Sessions newest first, at most `maxSessions`. */
  sessions: ZcodeDatabaseSessionRows[];
  /** Top-level sessions not returned because of `maxSessions`. */
  moreSessions: number;
  /** Child (subagent/fork) sessions and soft-deleted sessions, never imported. */
  skippedChildSessions: number;
  skippedDeletedSessions: number;
  sizeBytes: number;
  sha256Before: string;
  sha256After: string;
  sourceByteIdentical: boolean;
}

const sha256 = (parts: readonly Buffer[]) => {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return hash.digest("hex");
};

async function readOptional(path: string): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** The database's main file and WAL, read once each without opening SQLite on them. */
async function readStoreBytes(path: string): Promise<{ main: Buffer; wal?: Buffer }> {
  const main = await readOptional(path);
  if (!main) throw new Error("The ZCode database could not be read.");
  const wal = await readOptional(`${path}-wal`);
  return wal ? { main, wal } : { main };
}

type Row = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : String(value));
const num = (value: unknown) => (typeof value === "number" ? value : Number(value) || 0);

function columnsOf(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`pragma table_info(${table})`).all() as Row[]).map((row) => str(row.name)),
  );
}

/**
 * Reads up to `maxSessions` top-level, not-deleted sessions (newest first) from a private copy
 * of the ZCode database at `path`. Throws a user-readable error for an unreadable file, a file
 * that is not SQLite, or an unrecognized schema; the source is never written.
 */
export async function readZcodeSessionDatabase(
  path: string,
  options: { maxSessions: number },
): Promise<ZcodeDatabaseRead> {
  const before = await readStoreBytes(path);
  const sha256Before = sha256(before.wal ? [before.main, before.wal] : [before.main]);
  const folder = await mkdtemp(join(tmpdir(), "orvlet-zcode-import-"));
  let result: Omit<ZcodeDatabaseRead, "sha256After" | "sourceByteIdentical">;
  try {
    const copy = join(folder, "db.sqlite");
    await writeFile(copy, before.main, { mode: 0o600 });
    if (before.wal) await writeFile(`${copy}-wal`, before.wal, { mode: 0o600 });
    let db: DatabaseSync;
    try {
      db = new DatabaseSync(copy);
    } catch {
      throw new Error("The file is not a readable SQLite database; it was refused.");
    }
    try {
      try {
        for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
          const present = columnsOf(db, table);
          if (columns.some((column) => !present.has(column)))
            throw new Error("schema");
        }
      } catch {
        throw new Error(
          "The ZCode database has a schema this version of Orvlet does not recognize; nothing was imported from it.",
        );
      }
      const sessionColumns = columnsOf(db, "session");
      const hasDeleted = sessionColumns.has("time_deleted");
      const messageOrder = columnsOf(db, "message").has("sequence")
        ? "coalesce(sequence, 9223372036854775807), time_created, id"
        : "time_created, id";
      const partOrder = columnsOf(db, "part").has("sequence")
        ? "coalesce(sequence, 9223372036854775807), time_created, id"
        : "time_created, id";
      const count = (where: string) =>
        num((db.prepare(`select count(*) as n from session where ${where}`).get() as Row).n);
      const live = hasDeleted ? "time_deleted is null" : "1 = 1";
      const skippedChildSessions = count(`parent_id is not null and ${live}`);
      const skippedDeletedSessions = hasDeleted ? count("time_deleted is not null") : 0;
      const topLevel = count(`parent_id is null and ${live}`);
      const sessionRows = db
        .prepare(
          `select id, title, directory, time_created, time_updated from session
           where parent_id is null and ${live}
           order by time_updated desc, id limit ?`,
        )
        .all(options.maxSessions) as Row[];
      const messagesOf = db.prepare(
        `select id, data from message where session_id = ? order by ${messageOrder}`,
      );
      const partsOf = db.prepare(
        `select id, message_id, data from part where session_id = ? order by ${partOrder}`,
      );
      const sessions = sessionRows.map((row): ZcodeDatabaseSessionRows => {
        const id = str(row.id);
        return {
          session: {
            id,
            title: str(row.title),
            directory: str(row.directory),
            timeCreated: num(row.time_created),
            timeUpdated: num(row.time_updated),
          },
          messages: (messagesOf.all(id) as Row[]).map((message) => ({
            id: str(message.id),
            data: str(message.data),
          })),
          parts: (partsOf.all(id) as Row[]).map((part) => ({
            id: str(part.id),
            messageId: str(part.message_id),
            data: str(part.data),
          })),
        };
      });
      result = {
        sessions,
        moreSessions: Math.max(0, topLevel - sessions.length),
        skippedChildSessions,
        skippedDeletedSessions,
        sizeBytes: before.main.length + (before.wal?.length ?? 0),
        sha256Before,
      };
    } finally {
      db.close();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const after = await readStoreBytes(path).catch(() => undefined);
  const sha256After = after ? sha256(after.wal ? [after.main, after.wal] : [after.main]) : "";
  return { ...result, sha256After, sourceByteIdentical: sha256After === sha256Before };
}
