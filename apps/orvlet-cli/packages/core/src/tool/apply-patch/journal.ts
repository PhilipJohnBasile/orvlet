// Crash-safe ledger for ApplyPatch (specs/patch-and-structural-edit-tools.md "Effect ledger", row 2360).
//
// Idea ported from an earlier effect ledger by the same author (Apache-2.0 for Orvlet,
// see NOTICE.md); this is a TypeScript design for Orvlet's own ApplyPatch, not a copy of that code.
//
// Before the files are written, a pending journal holds each touched file's original bytes. If the
// process is killed mid-write, the next ApplyPatch call restores the files the interrupted run had
// already changed, then continues. After a successful write the journal becomes a committed ledger
// entry (file hashes only); sending the same patch again while the files are still in that state
// makes no change.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const JOURNAL_DIR = join(".orvlet", "patch-journal");
const KEEP_COMMITTED = 50;

interface JournalEntry {
  readonly path: string;
  /** SHA-256 of the file before the patch; null when it did not exist. */
  readonly beforeSha: string | null;
  /** Original bytes (base64) for restoring; present while pending. */
  readonly beforeBase64?: string | null;
  /** SHA-256 after the patch; null when the patch removed the file. Set when committed. */
  readonly afterSha?: string | null;
}

interface Journal {
  readonly id: string;
  readonly state: "pending" | "committed";
  readonly writtenAt: string;
  readonly entries: readonly JournalEntry[];
}

export interface PatchJournal {
  recover(): Promise<{ restored: string[] }>;
  /** True when this exact patch was already applied and its files are still in the applied state. */
  alreadyApplied(): Promise<boolean>;
  begin(paths: readonly string[]): Promise<void>;
  commit(): Promise<void>;
  abandon(): Promise<void>;
}

function sha(bytes: Buffer | null): string | null {
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

async function readBytes(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeAtomic(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, data);
  await rename(temporary, path);
}

export function patchJournalId(workspaceRoot: string, patchText: string): string {
  return createHash("sha256").update(workspaceRoot).update("\0").update(patchText).digest("hex");
}

export function createPatchJournal(workspaceRoot: string, patchText: string): PatchJournal {
  const directory = join(workspaceRoot, JOURNAL_DIR);
  const id = patchJournalId(workspaceRoot, patchText);
  const fileOf = (name: string) => join(directory, `${name}.json`);
  let paths: readonly string[] = [];

  async function load(name: string): Promise<Journal | undefined> {
    try {
      return JSON.parse(await readFile(fileOf(name), "utf8")) as Journal;
    } catch {
      return undefined;
    }
  }

  return {
    async recover() {
      const restored: string[] = [];
      let names: string[] = [];
      try {
        names = (await readdir(directory)).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
      } catch {
        return { restored };
      }
      for (const name of names) {
        const journal = await load(name);
        if (journal?.state !== "pending") continue;
        for (const entry of [...journal.entries].reverse()) {
          const current = sha(await readBytes(entry.path));
          if (current === entry.beforeSha) continue;
          if (entry.beforeBase64 === null || entry.beforeBase64 === undefined) await rm(entry.path, { force: true });
          else await writeAtomic(entry.path, Buffer.from(entry.beforeBase64, "base64"));
          restored.push(entry.path);
        }
        await rm(fileOf(name), { force: true });
      }
      return { restored };
    },

    async alreadyApplied() {
      const journal = await load(id);
      if (journal?.state !== "committed" || journal.entries.length === 0) return false;
      for (const entry of journal.entries) {
        if (sha(await readBytes(entry.path)) !== (entry.afterSha ?? null)) return false;
      }
      return true;
    },

    async begin(touched) {
      paths = touched;
      const entries: JournalEntry[] = [];
      for (const path of touched) {
        const bytes = await readBytes(path);
        entries.push({ path, beforeSha: sha(bytes), beforeBase64: bytes === null ? null : bytes.toString("base64") });
      }
      const journal: Journal = { id, state: "pending", writtenAt: new Date().toISOString(), entries };
      await writeAtomic(fileOf(id), JSON.stringify(journal));
    },

    async commit() {
      const before = await load(id);
      const entries: JournalEntry[] = [];
      for (const path of paths) {
        const original = before?.entries.find((entry) => entry.path === path);
        entries.push({ path, beforeSha: original?.beforeSha ?? null, afterSha: sha(await readBytes(path)) });
      }
      await writeAtomic(fileOf(id), JSON.stringify({ id, state: "committed", writtenAt: new Date().toISOString(), entries } satisfies Journal));
      // Keep the newest committed entries only.
      try {
        const names = (await readdir(directory)).filter((name) => name.endsWith(".json"));
        const committed: Array<{ name: string; at: string }> = [];
        for (const name of names) {
          const journal = await load(name.slice(0, -5));
          if (journal?.state === "committed") committed.push({ name, at: journal.writtenAt });
        }
        committed.sort((a, b) => b.at.localeCompare(a.at));
        for (const stale of committed.slice(KEEP_COMMITTED)) await rm(join(directory, stale.name), { force: true });
      } catch {
        // Pruning is best effort.
      }
    },

    async abandon() {
      await rm(fileOf(id), { force: true });
    },
  };
}
