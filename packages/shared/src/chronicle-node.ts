/**
 * Chronicle store files (specs/chronicle-screen-memory.md): one JSON line per entry in
 * `<data root>/chronicle/<YYYY-MM-DD>.jsonl`. Main appends and prunes; the agent's ChronicleSearch
 * reads. Node only.
 */
import { appendFile, chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { chronicleDayKey, type ChronicleEntry } from "./chronicle.js";

const FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u;

export function chronicleStoreDir(dataRoot: string): string {
  return join(dataRoot, "chronicle");
}

/** Main records the user's retention so a search never returns older entries. */
export async function writeChroniclePolicy(storeDir: string, policy: { retentionDays: number }): Promise<void> {
  await mkdir(storeDir, { recursive: true, mode: 0o700 });
  const file = join(storeDir, "policy.json");
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ retentionDays: policy.retentionDays }), { encoding: "utf8", mode: 0o600 });
  await rename(temporary, file);
}

export async function readChroniclePolicy(storeDir: string): Promise<{ retentionDays: number } | null> {
  try {
    const value = JSON.parse(await readFile(join(storeDir, "policy.json"), "utf8")) as { retentionDays?: unknown };
    return typeof value.retentionDays === "number" && value.retentionDays >= 1 ? { retentionDays: Math.min(30, Math.floor(value.retentionDays)) } : null;
  } catch {
    return null;
  }
}

export async function appendChronicleEntry(storeDir: string, entry: ChronicleEntry): Promise<void> {
  await mkdir(storeDir, { recursive: true, mode: 0o700 });
  await chmod(storeDir, 0o700).catch(() => undefined);
  const file = join(storeDir, `${chronicleDayKey(entry.capturedAt)}.jsonl`);
  await appendFile(file, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
}

/** Deletes day files older than `retentionDays` (by file name). Returns the removed names. */
export async function pruneChronicleStore(storeDir: string, retentionDays: number, now: number): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(storeDir);
  } catch {
    return [];
  }
  const oldest = chronicleDayKey(now - (retentionDays - 1) * 24 * 60 * 60 * 1000);
  const removed: string[] = [];
  for (const name of names) {
    const match = FILE_PATTERN.exec(name);
    if (match && match[1]! < oldest) {
      await rm(join(storeDir, name), { force: true });
      removed.push(name);
    }
  }
  return removed;
}

/** Entries captured at or after `sinceMs` (malformed lines are skipped). */
export async function readChronicleEntries(storeDir: string, sinceMs: number): Promise<ChronicleEntry[]> {
  let names: string[];
  try {
    names = await readdir(storeDir);
  } catch {
    return [];
  }
  const firstDay = chronicleDayKey(sinceMs);
  const entries: ChronicleEntry[] = [];
  for (const name of names.sort()) {
    const match = FILE_PATTERN.exec(name);
    if (!match || match[1]! < firstDay) continue;
    const text = await readFile(join(storeDir, name), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as ChronicleEntry;
        if (typeof entry.capturedAt === "number" && typeof entry.text === "string" && typeof entry.app === "string" && entry.capturedAt >= sinceMs) {
          entries.push(entry);
        }
      } catch {
        // A partly written line is skipped.
      }
    }
  }
  return entries;
}

export async function deleteChronicleStore(storeDir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(storeDir);
  } catch {
    return;
  }
  for (const name of names) if (FILE_PATTERN.test(name)) await rm(join(storeDir, name), { force: true });
}
