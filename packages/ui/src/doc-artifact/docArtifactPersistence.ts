// Autosave and conflict handling for the doc artifact over the workspace file owner
// (specs/doc-artifact.md). The UI never writes files itself: `IFileService` does, with a hash check.
import type { ReadWorkspaceTextFileResult, WriteWorkspaceTextFileResult } from "@orvlet/shared";
import { mergeDocs, parseDoc, serializeDoc, type DocArtifact } from "./docArtifactModel.js";

export const DOC_AUTOSAVE_MS = 800;

export interface DocFilePort {
  read(): Promise<ReadWorkspaceTextFileResult>;
  write(content: string, expectedSha256: string): Promise<WriteWorkspaceTextFileResult>;
}

export interface DocSession {
  base: DocArtifact;
  sha256: string;
}

export type DocLoadResult = { ok: true; doc: DocArtifact; sha256: string } | { ok: false; message: string };

export async function loadDoc(port: DocFilePort): Promise<DocLoadResult> {
  const read = await port.read();
  if (read.status !== "ok") return { ok: false, message: read.message };
  const doc = parseDoc(read.content);
  return doc ? { ok: true, doc, sha256: read.version.sha256 } : { ok: false, message: "This file is not a document artifact." };
}

export type DocSaveResult =
  | { ok: true; doc: DocArtifact; sha256: string; merged: boolean }
  | { ok: false; message: string };

/** Saves `local`; on a conflict merges with the file on disk and saves the merge on its hash. */
export async function saveDoc(port: DocFilePort, session: DocSession, local: DocArtifact): Promise<DocSaveResult> {
  const first = await port.write(serializeDoc(local), session.sha256);
  if (first.status === "saved") return { ok: true, doc: local, sha256: first.version.sha256, merged: false };
  if (first.status === "refused") return { ok: false, message: first.message };
  if (!first.current || first.current.content === undefined) return { ok: false, message: "The document changed on disk and cannot be merged." };
  const disk = parseDoc(first.current.content);
  if (!disk) return { ok: false, message: "The document on disk is not a valid document artifact." };
  const merged = mergeDocs(session.base, local, disk);
  const second = await port.write(serializeDoc(merged), first.current.version.sha256);
  if (second.status === "saved") return { ok: true, doc: merged, sha256: second.version.sha256, merged: true };
  return { ok: false, message: second.status === "refused" ? second.message : "The document changed again; try again." };
}

export interface DocAutosaver {
  schedule(): void;
  flush(): Promise<void>;
  dispose(): void;
}

export interface Scheduler {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realScheduler: Scheduler = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Debounced saver; `run` performs one save, and flushes never overlap. */
export function createAutosaver(run: () => Promise<void>, scheduler: Scheduler = realScheduler, ms = DOC_AUTOSAVE_MS): DocAutosaver {
  let handle: unknown = null;
  let chain: Promise<void> = Promise.resolve();
  const clear = () => {
    if (handle !== null) scheduler.clear(handle);
    handle = null;
  };
  const flush = () => {
    clear();
    chain = chain.then(run, run);
    return chain;
  };
  return {
    schedule() {
      clear();
      handle = scheduler.set(() => void flush(), ms);
    },
    flush,
    dispose: clear,
  };
}
