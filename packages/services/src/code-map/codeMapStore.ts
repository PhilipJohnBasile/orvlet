// Host-owned storage of code map indexes (specs/code-map.md, "Storage"). An index file is disposable:
// a missing, unreadable or foreign one means "not built".
import { createHash } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile } from "@orvlet/shared/node";
import { CODE_MAP_LANGUAGES } from "@orvlet/shared";
import { getAppConfigDir } from "#src/paths.js";
import { CODE_MAP_SCHEMA_VERSION, type StoredCodeMapIndex } from "./codeMapModel.js";

const INDEX_FILE = "index-v1.json";
const LANGUAGES = new Set<string>(CODE_MAP_LANGUAGES);

export function getDefaultCodeMapDirectory(): string {
  return join(getAppConfigDir(), "code-map");
}

export interface CodeMapStore {
  readonly directory: string;
  folderFor(workspaceKey: string): string;
  /** The index and its file modification time; undefined when missing or invalid. */
  read(workspaceKey: string): Promise<{ index: StoredCodeMapIndex; mtimeMs: number } | undefined>;
  /** Modification time of the index file, without reading it. */
  modifiedAt(workspaceKey: string): Promise<number | undefined>;
  write(index: StoredCodeMapIndex): Promise<void>;
  remove(workspaceKey: string): Promise<void>;
}

/** Structural check of a parsed index; the file is ours (0600), so this guards against damage. */
export function isStoredCodeMapIndex(value: unknown, workspaceKey: string): value is StoredCodeMapIndex {
  if (!value || typeof value !== "object") return false;
  const index = value as Partial<StoredCodeMapIndex>;
  if (index.schemaVersion !== CODE_MAP_SCHEMA_VERSION || index.workspaceKey !== workspaceKey) return false;
  if (typeof index.root !== "string" || typeof index.indexedAt !== "number" || typeof index.extractorVersion !== "number") return false;
  if (!Array.isArray(index.files) || !Array.isArray(index.chunks) || !Array.isArray(index.skipped)) return false;
  return index.files.every(
    (file) =>
      file &&
      typeof file.path === "string" &&
      LANGUAGES.has(file.language) &&
      Array.isArray(file.definitions) &&
      Array.isArray(file.calls) &&
      Array.isArray(file.imports) &&
      file.references !== null &&
      typeof file.references === "object",
  );
}

export function createCodeMapStore(directory: string = getDefaultCodeMapDirectory()): CodeMapStore {
  const folderFor = (workspaceKey: string): string =>
    join(directory, createHash("sha256").update(workspaceKey).digest("hex").slice(0, 32));
  const indexPath = (workspaceKey: string): string => join(folderFor(workspaceKey), INDEX_FILE);
  return {
    directory,
    folderFor,
    async read(workspaceKey) {
      const path = indexPath(workspaceKey);
      try {
        const [content, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
        const parsed: unknown = JSON.parse(content);
        return isStoredCodeMapIndex(parsed, workspaceKey) ? { index: parsed, mtimeMs: info.mtimeMs } : undefined;
      } catch {
        return undefined;
      }
    },
    async modifiedAt(workspaceKey) {
      return (await stat(indexPath(workspaceKey)).catch(() => undefined))?.mtimeMs;
    },
    async write(index) {
      await atomicWritePrivateTextFile(indexPath(index.workspaceKey), JSON.stringify(index));
    },
    async remove(workspaceKey) {
      await rm(folderFor(workspaceKey), { recursive: true, force: true });
    },
  };
}
