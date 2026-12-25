// Index record shapes and atomic private storage helper for LocalFileSearchService.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LocalSearchKind } from "@orvlet/shared/local-file-search";
import type { MediaSegment } from "@orvlet/shared/local-media-moments";

export interface LocalSearchTextMeaningPort {
  available(): Promise<boolean>;
  prepareDocumentText?(text: string): string;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<{ model: string; vectors: (number[] | null)[] } | null>;
}

export interface FrameEntry {
  t: number;
  v: number[];
}

export interface IndexEntry {
  path: string;
  kind: LocalSearchKind;
  size: number;
  mtimeMs: number;
  text?: string;
  vector?: number[];
  textVector?: number[];
  textIdentity?: string;
  frames?: FrameEntry[];
  segments?: MediaSegment[];
  /** Model identity of the segment vectors. */
  segmentIdentity?: string;
  /** Model identity of the vectors; vectors of another identity are made again. */
  identity?: string;
  error?: string;
}

export interface IndexFile {
  version: 1;
  entries: IndexEntry[];
}

export async function writePrivate(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
