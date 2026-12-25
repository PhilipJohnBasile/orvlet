// File-backed export journal (specs/google-docs-slides-export.md, "Journal"): survives restart and is
// shared by every Host process of the same data root under a file lock.
import { readFile, rename } from "node:fs/promises";
import { atomicWritePrivateTextFile, withFileLock } from "../node/privateFilePersistence.js";
import type { ExportJournal, ExportJournalRecord, ExportState } from "./exporter.js";

const MAX_RECORDS = 1_000;
const STATES: readonly ExportState[] = ["creating", "created", "filled", "verified", "failed", "uncertain"];

function validRecord(value: unknown): value is ExportJournalRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.key === "string" &&
    (r.kind === "document" || r.kind === "deck") &&
    typeof r.accountId === "string" &&
    typeof r.identity === "string" &&
    typeof r.title === "string" &&
    typeof r.contentHash === "string" &&
    typeof r.at === "number" &&
    STATES.includes(r.state as ExportState) &&
    (r.remoteId === undefined || typeof r.remoteId === "string") &&
    (r.url === undefined || typeof r.url === "string") &&
    (r.folderId === undefined || typeof r.folderId === "string") &&
    (r.note === undefined || typeof r.note === "string")
  );
}

export class ExportJournalUnreadableError extends Error {
  constructor(readonly keptAt: string) {
    super(`The Google export journal could not be read; it was kept as ${keptAt}. Exports are refused until it is resolved because Orvlet cannot tell whether a file already exists.`);
    this.name = "ExportJournalUnreadableError";
  }
}

export class FileExportJournal implements ExportJournal {
  constructor(private readonly filePath: string, private readonly clock: () => number = Date.now) {}

  private async read(): Promise<Map<string, ExportJournalRecord>> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }
    try {
      const parsed = JSON.parse(text) as { version?: unknown; records?: unknown };
      if (parsed.version !== 1 || !parsed.records || typeof parsed.records !== "object" || Array.isArray(parsed.records)) throw new Error("shape");
      const out = new Map<string, ExportJournalRecord>();
      for (const [key, record] of Object.entries(parsed.records as Record<string, unknown>)) {
        if (!validRecord(record) || record.key !== key) throw new Error("record");
        out.set(key, record);
      }
      return out;
    } catch {
      const keptAt = `${this.filePath}.unreadable-${this.clock()}`;
      await rename(this.filePath, keptAt).catch(() => undefined);
      throw new ExportJournalUnreadableError(keptAt);
    }
  }

  private async write(records: Map<string, ExportJournalRecord>): Promise<void> {
    let entries = [...records.entries()];
    if (entries.length > MAX_RECORDS) {
      // Keep unresolved records (they guard against duplicates) and the newest finished ones.
      const open = entries.filter(([, r]) => r.state !== "verified" && r.state !== "failed");
      const done = entries.filter(([, r]) => r.state === "verified" || r.state === "failed").sort((a, b) => b[1].at - a[1].at);
      entries = [...open, ...done.slice(0, Math.max(0, MAX_RECORDS - open.length))];
    }
    await atomicWritePrivateTextFile(this.filePath, `${JSON.stringify({ version: 1, records: Object.fromEntries(entries) })}\n`);
  }

  async get(key: string): Promise<ExportJournalRecord | undefined> {
    return withFileLock(this.filePath, async () => (await this.read()).get(key));
  }

  async put(record: ExportJournalRecord): Promise<void> {
    await withFileLock(this.filePath, async () => {
      const records = await this.read();
      records.set(record.key, { ...record });
      await this.write(records);
    });
  }

  async compareAndPut(record: ExportJournalRecord, expected: ExportState | undefined): Promise<boolean> {
    return withFileLock(this.filePath, async () => {
      const records = await this.read();
      if (records.get(record.key)?.state !== expected) return false;
      records.set(record.key, { ...record });
      await this.write(records);
      return true;
    });
  }
}
