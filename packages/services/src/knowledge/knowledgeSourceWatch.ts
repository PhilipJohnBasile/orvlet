// Native filesystem notifications are hints; the existing indexer remains the content authority.
import { watch, type FSWatcher } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { isSecretFilePath } from "@orvlet/shared";
import type { StoredKnowledgeSource } from "./knowledgeStore.js";

export interface KnowledgeSourceWatcher {
  close(): void;
}
export type StartKnowledgeSourceWatch = (
  source: StoredKnowledgeSource,
  changed: () => void,
  failed: (error: unknown) => void,
) => KnowledgeSourceWatcher;

export async function knowledgeSourceIdentity(source: StoredKnowledgeSource): Promise<string> {
  const [link, target, resolved] = await Promise.all([
    lstat(source.path),
    stat(source.path),
    realpath(source.path),
  ]);
  if (isSecretFilePath(source.path) || isSecretFilePath(resolved))
    throw new Error("This source may contain secrets and cannot be watched.");
  if (
    source.kind === "folder" ? !target.isDirectory() || link.isSymbolicLink() : !target.isFile()
  ) {
    throw new Error("The source type changed. Remove and add it again.");
  }
  return `${link.dev}:${link.ino}:${target.dev}:${target.ino}:${resolved}`;
}

function relevant(source: StoredKnowledgeSource, name: string | Buffer | null): boolean {
  if (name === null) return true;
  const path = name.toString();
  if (isAbsolute(path) || path.split(sep).includes("..")) return true;
  const parts = path.split(sep);
  if (parts.at(-1) === ".gitignore") return true;
  if (
    parts.some((part) => part === "node_modules" || part === "__pycache__") ||
    parts.slice(0, -1).some((part) => part.startsWith("."))
  )
    return false;
  return !isSecretFilePath(`${source.path}${sep}${path}`);
}

export const startKnowledgeSourceWatch: StartKnowledgeSourceWatch = (source, changed, failed) => {
  const handles: FSWatcher[] = [];
  let closed = false;
  const close = () => {
    closed = true;
    for (const handle of handles) handle.close();
  };
  try {
    const main = watch(
      source.path,
      { recursive: source.kind === "folder", persistent: false },
      (_event, name) => {
        if (!closed && (source.kind === "file" || relevant(source, name))) changed();
      },
    );
    handles.push(main);
    // Watching the parent preserves atomic-save/deletion notification when the source inode changes.
    const parent = watch(dirname(source.path), { persistent: false }, (_event, name) => {
      if (
        !closed &&
        (name === null ||
          relative(dirname(source.path), source.path) === name.toString() ||
          basename(source.path) === name.toString())
      )
        changed();
    });
    handles.push(parent);
    for (const handle of handles)
      handle.on("error", (error) => {
        if (!closed) {
          close();
          failed(error);
        }
      });
    return { close };
  } catch (error) {
    close();
    throw error;
  }
};
