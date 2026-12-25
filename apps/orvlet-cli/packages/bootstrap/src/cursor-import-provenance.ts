import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import type { TaskBundle } from "@orvlet/shared/task-bundle";

export interface CursorImportProvenance {
  version: 1;
  composerId: string;
  owner: string;
  directory: string;
  count: number;
  revision: string;
}

export function cursorEntryRevision(entries: TaskBundle["entries"]): string {
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export function readCursorImportProvenance(value: unknown): CursorImportProvenance | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const p = value as Record<string, unknown>;
  if (p.version !== 1 || typeof p.composerId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/u.test(p.composerId) ||
      typeof p.owner !== "string" || !isAbsolute(p.owner) || p.owner.length > 4096 ||
      typeof p.directory !== "string" || !isAbsolute(p.directory) || p.directory.length > 4096 ||
      typeof p.count !== "number" || !Number.isSafeInteger(p.count) || p.count < 0 || p.count > 5000 ||
      typeof p.revision !== "string" || !/^[a-f0-9]{64}$/u.test(p.revision)) return undefined;
  return p as unknown as CursorImportProvenance;
}

export function createCursorImportProvenance(
  source: { composerId: string; owner: string }, directory: string, bundle: TaskBundle,
): CursorImportProvenance {
  const value = { version: 1, ...source, owner: normalize(source.owner), directory: normalize(directory),
    count: bundle.entries.length, revision: cursorEntryRevision(bundle.entries) };
  const parsed = readCursorImportProvenance(value);
  if (!parsed || bundle.source.kind !== "cursor") throw new Error("Invalid selected Cursor import source.");
  return parsed;
}
