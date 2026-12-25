// Memory snapshots (specs/memory-snapshots.md): a deterministic, SHA-256-sealed copy of one project
// memory folder that can be verified offline and imported into another folder. The digest proves
// the bytes are intact, not who wrote them, so an import never trusts the snapshot's provenance:
// every imported memory becomes the model's, loses pin approvals and user-edit claims, and records
// where it came from. Imports never overwrite, pass the store's secret and exclusion guards, and
// are recorded as one memory change that can be undone.

import { createHash } from "node:crypto";

import { parseDocument } from "yaml";

import { frontmatterHasAliases } from "./frontmatter-aliases.js";
import {
  MEMORY_EXISTING_NAME_PATTERN,
  parseMemoryFile,
  updateMemoryFileContent,
  type MemoryAuthor,
} from "./record.js";
import { FileMemoryStore, MemoryStoreError, assertNoSecrets } from "./store.js";
import { validMemoryBody, validMemoryDescription } from "./store-guards.js";

export const MEMORY_SNAPSHOT_FORMAT = "orvlet-memory-snapshot";
export const MEMORY_SNAPSHOT_VERSION = 1;
export const MEMORY_SNAPSHOT_MAX_ENTRIES = 10_000;
export const MEMORY_SNAPSHOT_MAX_ENTRY_CHARS = 64 * 1024;
export const MEMORY_SNAPSHOT_MAX_FILE_BYTES = 64 * 1024 * 1024;

export type MemorySnapshotEntryState = "active" | "archived";

export interface MemorySnapshotEntry {
  name: string;
  state: MemorySnapshotEntryState;
  /** SHA-256 of `content`. */
  sha256: string;
  /** The memory file, LF line endings. */
  content: string;
}

export interface MemorySnapshot {
  format: typeof MEMORY_SNAPSHOT_FORMAT;
  version: typeof MEMORY_SNAPSHOT_VERSION;
  /** When it was written; not part of the digest, so the same memories always seal the same way. */
  createdAt: string;
  entries: MemorySnapshotEntry[];
  /** SHA-256 over the canonical serialization of format, version and entries. */
  digest: string;
}

export interface MemorySnapshotVerification {
  valid: boolean;
  /** The digest recomputed from the entries (present when the shape could be read). */
  digest?: string;
  entries: number;
  active: number;
  archived: number;
  problems: string[];
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const FRONTMATTER_PATTERN = /^(﻿?---\n)([\s\S]*?)(\n---)(?=\n|$)/u;

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The canonical bytes the digest covers: fixed key order, entries sorted by state then name. */
function canonicalPayload(entries: readonly MemorySnapshotEntry[]): string {
  return JSON.stringify({
    format: MEMORY_SNAPSHOT_FORMAT,
    version: MEMORY_SNAPSHOT_VERSION,
    entries: entries.map((entry) => ({ name: entry.name, state: entry.state, sha256: entry.sha256, content: entry.content })),
  });
}

function compareEntries(left: MemorySnapshotEntry, right: MemorySnapshotEntry): number {
  if (left.state !== right.state) return left.state === "active" ? -1 : 1;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

/** Builds a sealed snapshot from entries (sorted here; the caller's order does not matter). */
export function sealMemorySnapshot(entries: readonly Omit<MemorySnapshotEntry, "sha256">[], createdAt: string): MemorySnapshot {
  const sealed = entries
    .map((entry) => {
      const content = entry.content.replace(/\r\n?/gu, "\n");
      return { name: entry.name, state: entry.state, sha256: sha256(content), content };
    })
    .sort(compareEntries);
  return {
    format: MEMORY_SNAPSHOT_FORMAT,
    version: MEMORY_SNAPSHOT_VERSION,
    createdAt,
    entries: sealed,
    digest: sha256(canonicalPayload(sealed)),
  };
}

/** Deterministic serialization (two-space JSON, trailing newline). */
export function serializeMemorySnapshot(snapshot: MemorySnapshot): string {
  return `${JSON.stringify(
    {
      format: snapshot.format,
      version: snapshot.version,
      createdAt: snapshot.createdAt,
      entries: snapshot.entries.map((entry) => ({ name: entry.name, state: entry.state, sha256: entry.sha256, content: entry.content })),
      digest: snapshot.digest,
    },
    null,
    2,
  )}\n`;
}

/** Reads every active and archived memory file of a folder into a sealed snapshot. */
export async function exportMemorySnapshot(store: FileMemoryStore, createdAt: string): Promise<MemorySnapshot> {
  const entries: Omit<MemorySnapshotEntry, "sha256">[] = [];
  for (const state of ["active", "archived"] as const) {
    const archived = state === "archived";
    for (const record of await store.list({ archived })) {
      const loaded = await store.readOptional(store.pathFor(record.name, { archived }));
      if (loaded) entries.push({ name: record.name, state, content: loaded.content });
    }
  }
  if (entries.length > MEMORY_SNAPSHOT_MAX_ENTRIES) {
    throw new MemoryStoreError(`This memory folder has more than ${MEMORY_SNAPSHOT_MAX_ENTRIES} memories; a snapshot holds at most that many.`);
  }
  return sealMemorySnapshot(entries, createdAt);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Checks a snapshot's shape, every entry hash and the digest. Integrity only: a valid snapshot can
 * still have been written by anyone. Never throws.
 */
export function verifyMemorySnapshot(text: string): { verification: MemorySnapshotVerification; snapshot?: MemorySnapshot } {
  const problems: string[] = [];
  const fail = (problem: string): { verification: MemorySnapshotVerification } => ({
    verification: { valid: false, entries: 0, active: 0, archived: 0, problems: [problem] },
  });
  if (Buffer.byteLength(text, "utf8") > MEMORY_SNAPSHOT_MAX_FILE_BYTES) return fail("The snapshot is larger than 64 MiB.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("The snapshot is not valid JSON.");
  }
  if (!isRecord(parsed)) return fail("The snapshot is not a JSON object.");
  if (parsed.format !== MEMORY_SNAPSHOT_FORMAT) return fail(`This is not an Orvlet memory snapshot (format must be "${MEMORY_SNAPSHOT_FORMAT}").`);
  if (parsed.version !== MEMORY_SNAPSHOT_VERSION) return fail(`Unsupported memory snapshot version ${JSON.stringify(parsed.version)}; this Orvlet reads version ${MEMORY_SNAPSHOT_VERSION}.`);
  if (typeof parsed.createdAt !== "string" || Number.isNaN(Date.parse(parsed.createdAt))) problems.push("createdAt is not a timestamp.");
  if (typeof parsed.digest !== "string" || !SHA256_PATTERN.test(parsed.digest)) problems.push("digest is not a SHA-256 hex string.");
  if (!Array.isArray(parsed.entries)) return fail("entries is not a list.");
  if (parsed.entries.length > MEMORY_SNAPSHOT_MAX_ENTRIES) return fail(`The snapshot has more than ${MEMORY_SNAPSHOT_MAX_ENTRIES} entries.`);
  const entries: MemorySnapshotEntry[] = [];
  const seen = new Set<string>();
  parsed.entries.forEach((raw, index) => {
    const at = `entries[${index}]`;
    if (!isRecord(raw)) return problems.push(`${at} is not an object.`);
    const { name, state, sha256: hash, content } = raw;
    if (typeof name !== "string" || !MEMORY_EXISTING_NAME_PATTERN.test(name) || name.toUpperCase() === "MEMORY") {
      return problems.push(`${at} has an invalid memory name.`);
    }
    if (state !== "active" && state !== "archived") return problems.push(`${at} (${name}) has an invalid state.`);
    if (typeof content !== "string") return problems.push(`${at} (${name}) has no content.`);
    if (content.length > MEMORY_SNAPSHOT_MAX_ENTRY_CHARS) return problems.push(`${at} (${name}) is longer than 64 KiB.`);
    if (content.includes("\r")) return problems.push(`${at} (${name}) is not LF-normalized.`);
    if (typeof hash !== "string" || hash !== sha256(content)) return problems.push(`${at} (${name}) does not match its SHA-256.`);
    const key = `${state}/${name}`;
    if (seen.has(key)) return problems.push(`${at} (${name}) appears twice.`);
    seen.add(key);
    entries.push({ name, state, sha256: hash, content });
  });
  const sorted = [...entries].sort(compareEntries);
  if (sorted.some((entry, index) => entry !== entries[index])) problems.push("entries are not in canonical order.");
  const digest = sha256(canonicalPayload(entries));
  if (problems.length === 0 && digest !== parsed.digest) problems.push("The digest does not match the entries; the snapshot was changed or damaged.");
  const verification: MemorySnapshotVerification = {
    valid: problems.length === 0,
    digest,
    entries: entries.length,
    active: entries.filter((entry) => entry.state === "active").length,
    archived: entries.filter((entry) => entry.state === "archived").length,
    problems,
  };
  if (!verification.valid) return { verification };
  return {
    verification,
    snapshot: {
      format: MEMORY_SNAPSHOT_FORMAT,
      version: MEMORY_SNAPSHOT_VERSION,
      createdAt: parsed.createdAt as string,
      entries,
      digest,
    },
  };
}

export type MemorySnapshotImportOutcome = "imported" | "exists" | "refused";

export interface MemorySnapshotImportItem {
  name: string;
  state: MemorySnapshotEntryState;
  outcome: MemorySnapshotImportOutcome;
  /** Why it was not imported, in English. */
  reason?: string;
  /** The author the snapshot claimed (imported memories are always the model's). */
  claimedAuthor?: MemoryAuthor;
}

export interface MemorySnapshotImportResult {
  digest: string;
  dryRun: boolean;
  items: MemorySnapshotImportItem[];
  imported: number;
  /** The undo record of this import (absent for a dry run or when nothing was imported). */
  changeId?: string;
}

/** The memory file to write for one entry, or the reason it is refused. */
function importedContent(entry: MemorySnapshotEntry, digest: string, at: string): { content: string; claimedAuthor: MemoryAuthor; description: string } | { refusal: string } {
  const match = FRONTMATTER_PATTERN.exec(entry.content);
  if (!match) return { refusal: "it has no frontmatter." };
  try {
    const document = parseDocument(match[2]!);
    if (document.errors.length > 0 || frontmatterHasAliases(document) || !isRecord(document.toJS())) {
      return { refusal: "its frontmatter is not a plain YAML mapping." };
    }
  } catch {
    return { refusal: "its frontmatter is not a plain YAML mapping." };
  }
  const record = parseMemoryFile(entry.name, entry.content, 0);
  let description: string;
  try {
    description = validMemoryDescription(record.description);
    validMemoryBody(record.body, { required: true });
    assertNoSecrets([description, record.body]);
  } catch (error) {
    return { refusal: error instanceof Error ? error.message : String(error) };
  }
  const content = updateMemoryFileContent(entry.content, {
    name: entry.name,
    patch: { importedFrom: { snapshot: digest, at, claimedAuthor: record.author } },
  });
  return { content, claimedAuthor: record.author, description };
}

/**
 * Imports a verified snapshot into a store. A name that already exists (active or archived) is left
 * alone; an entry the secret guard, an exclusion or the record checks refuse is reported. With
 * `dryRun` nothing is written. Writes are one undoable memory change (`changeId`).
 */
export async function importMemorySnapshot(input: {
  store: FileMemoryStore;
  snapshot: MemorySnapshot;
  changeId: string;
  importedAt: string;
  dryRun?: boolean;
}): Promise<MemorySnapshotImportResult> {
  const { store, snapshot } = input;
  const plan: { item: MemorySnapshotImportItem; write?: { path: string; content: string; description: string } }[] = [];
  for (const entry of snapshot.entries) {
    const archived = entry.state === "archived";
    const base = { name: entry.name, state: entry.state };
    if ((await store.get(entry.name)) || (await store.get(entry.name, { archived: true }))) {
      plan.push({ item: { ...base, outcome: "exists", reason: "a memory with this name already exists here; it was left unchanged." } });
      continue;
    }
    const prepared = importedContent(entry, snapshot.digest, input.importedAt);
    if ("refusal" in prepared) {
      plan.push({ item: { ...base, outcome: "refused", reason: prepared.refusal } });
      continue;
    }
    if (!archived) {
      try {
        const record = parseMemoryFile(entry.name, prepared.content, 0);
        await store.assertAllowedByExclusions({ name: entry.name, description: record.description, body: record.body });
      } catch (error) {
        plan.push({ item: { ...base, outcome: "refused", reason: error instanceof Error ? error.message : String(error) } });
        continue;
      }
    }
    let path: string;
    try {
      path = store.pathFor(entry.name, { archived });
    } catch (error) {
      plan.push({ item: { ...base, outcome: "refused", reason: error instanceof Error ? error.message : String(error) } });
      continue;
    }
    plan.push({
      item: { ...base, outcome: "imported", claimedAuthor: prepared.claimedAuthor },
      write: { path, content: prepared.content, description: prepared.description },
    });
  }
  const writes = plan.filter((step) => step.write);
  const result: MemorySnapshotImportResult = {
    digest: snapshot.digest,
    dryRun: input.dryRun === true,
    items: plan.map((step) => step.item),
    imported: writes.length,
  };
  if (input.dryRun || writes.length === 0) return result;
  const { journal } = await store.recordChange(
    input.changeId,
    () => writes.map((step) => step.item.name),
    async () => {
      for (const step of writes) {
        await store.write(step.write!.path, step.write!.content);
        if (step.item.state === "active") await store.upsertIndexLine(step.item.name, step.write!.description);
      }
    },
  );
  await store.saveUndoJournal(journal);
  await store.bumpRevision();
  return { ...result, changeId: input.changeId };
}
