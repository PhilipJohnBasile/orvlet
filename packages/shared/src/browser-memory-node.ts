/**
 * Browser memory store files (specs/browser-memory.md): `<data root>/browser-memory/entries.jsonl`
 * (one JSON line per page visit) and `policy.json` (the switch, visible sites and retention). Main
 * is the only writer; the agent's BrowserMemorySearch only reads. Node only.
 */
import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BROWSER_MEMORY_DEFAULT_RETENTION_DAYS,
  BROWSER_MEMORY_MAX_ENTRIES,
  BROWSER_MEMORY_MAX_RETENTION_DAYS,
  type BrowserMemoryEntry,
  type BrowserMemoryPolicy,
} from "./browser-memory.js";

export function browserMemoryStoreDir(dataRoot: string): string {
  return join(dataRoot, "browser-memory");
}

const entriesFile = (storeDir: string) => join(storeDir, "entries.jsonl");
const policyFile = (storeDir: string) => join(storeDir, "policy.json");

async function ensureDir(storeDir: string): Promise<void> {
  await mkdir(storeDir, { recursive: true, mode: 0o700 });
  await chmod(storeDir, 0o700).catch(() => undefined);
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, text, { encoding: "utf8", mode: 0o600 });
  await rename(temporary, file);
}

export async function writeBrowserMemoryPolicy(storeDir: string, policy: BrowserMemoryPolicy): Promise<void> {
  await ensureDir(storeDir);
  await atomicWrite(policyFile(storeDir), JSON.stringify({ enabled: policy.enabled, sites: policy.sites, retentionDays: policy.retentionDays }));
}

/** The policy Main last wrote, or null (no policy: nothing is visible). */
export async function readBrowserMemoryPolicy(storeDir: string): Promise<BrowserMemoryPolicy | null> {
  try {
    const value = JSON.parse(await readFile(policyFile(storeDir), "utf8")) as Partial<BrowserMemoryPolicy>;
    if (typeof value.enabled !== "boolean" || !Array.isArray(value.sites)) return null;
    const retention = typeof value.retentionDays === "number" && value.retentionDays >= 1 ? Math.floor(value.retentionDays) : BROWSER_MEMORY_DEFAULT_RETENTION_DAYS;
    return {
      enabled: value.enabled,
      sites: value.sites.filter((site): site is string => typeof site === "string"),
      retentionDays: Math.min(BROWSER_MEMORY_MAX_RETENTION_DAYS, retention),
    };
  } catch {
    return null;
  }
}

function isEntry(value: unknown): value is BrowserMemoryEntry {
  const entry = value as Partial<BrowserMemoryEntry>;
  return (
    typeof entry?.id === "string" &&
    typeof entry.visitedAt === "number" &&
    typeof entry.origin === "string" &&
    typeof entry.url === "string" &&
    typeof entry.title === "string" &&
    typeof entry.excerpt === "string"
  );
}

/** Every stored entry, oldest first (malformed lines are skipped). */
export async function readBrowserMemoryEntries(storeDir: string): Promise<BrowserMemoryEntry[]> {
  let text: string;
  try {
    text = await readFile(entriesFile(storeDir), "utf8");
  } catch {
    return [];
  }
  const entries: BrowserMemoryEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as unknown;
      if (isEntry(value)) entries.push(value);
    } catch {
      // A partly written line is skipped.
    }
  }
  return entries;
}

export async function appendBrowserMemoryEntry(storeDir: string, entry: BrowserMemoryEntry): Promise<void> {
  await ensureDir(storeDir);
  const file = entriesFile(storeDir);
  await appendFile(file, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600).catch(() => undefined);
}

/** Rewrites the store with the entries `keep` accepts. Returns how many were removed. */
export async function rewriteBrowserMemoryEntries(storeDir: string, keep: (entry: BrowserMemoryEntry) => boolean): Promise<number> {
  const entries = await readBrowserMemoryEntries(storeDir);
  const kept = entries.filter(keep);
  if (kept.length === entries.length) return 0;
  if (kept.length === 0) await rm(entriesFile(storeDir), { force: true });
  else await atomicWrite(entriesFile(storeDir), `${kept.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return entries.length - kept.length;
}

/** Removes entries older than the retention, then the oldest beyond the entry cap. */
export async function pruneBrowserMemoryStore(storeDir: string, retentionDays: number, now: number): Promise<number> {
  const since = now - retentionDays * 24 * 60 * 60 * 1000;
  const entries = await readBrowserMemoryEntries(storeDir);
  const fresh = entries.filter((entry) => entry.visitedAt >= since);
  const overflow = Math.max(0, fresh.length - BROWSER_MEMORY_MAX_ENTRIES);
  const keepIds = new Set(fresh.slice(overflow).map((entry) => entry.id));
  return rewriteBrowserMemoryEntries(storeDir, (entry) => keepIds.has(entry.id));
}

export async function deleteBrowserMemoryStore(storeDir: string): Promise<void> {
  await rm(entriesFile(storeDir), { force: true });
}
