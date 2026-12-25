// `MEMORY.md` maintenance for the file memory store (specs/agent-memory.md, "Index"): one line per
// memory the store writes, replacing only the line that links that exact file and leaving every
// other line untouched. Every read and write goes through the store's guarded file access.

import { join } from "node:path";

import { MEMORY_INDEX_FILE_NAME } from "./record.js";
import { linksMemory } from "./store-guards.js";

interface IndexFile {
  content: string;
}

/** The part of the store this module uses; the store passes itself. */
export interface MemoryIndexIO<File extends IndexFile> {
  readonly rootDir: string;
  readOptional(path: string): Promise<File | undefined>;
  write(path: string, content: string, previous?: File): Promise<void>;
}

export function memoryTitle(name: string): string {
  const words = name.replace(/[-_]+/gu, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

/** Read-modify-write of MEMORY.md with its revision; a concurrent change is re-read once. */
async function editIndex<File extends IndexFile>(io: MemoryIndexIO<File>, mutate: (lines: string[]) => boolean): Promise<void> {
  const path = join(io.rootDir, MEMORY_INDEX_FILE_NAME);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = await io.readOptional(path);
    const lines = existing ? existing.content.replace(/\n$/u, "").split("\n") : [];
    if (existing && existing.content === "") lines.length = 0;
    if (!mutate(lines)) return;
    try {
      await io.write(path, `${lines.join("\n")}\n`, existing);
      return;
    } catch (error) {
      if (attempt === 1) throw error;
    }
  }
}

export async function upsertMemoryIndexLine<File extends IndexFile>(io: MemoryIndexIO<File>, name: string, description: string): Promise<void> {
  const line = `- [${memoryTitle(name)}](${name}.md) — ${description}`;
  await editIndex(io, (lines) => {
    const index = lines.findIndex((existing) => linksMemory(existing, name));
    if (index >= 0) {
      if (lines[index] === line) return false;
      lines[index] = line;
      return true;
    }
    while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
    lines.push(line);
    return true;
  });
}

/** Removes every line that links the memory (the store's line and any written by hand). */
export async function removeMemoryIndexLine<File extends IndexFile>(io: MemoryIndexIO<File>, name: string): Promise<void> {
  await editIndex(io, (lines) => {
    const before = lines.length;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      if (linksMemory(lines[index]!, name)) lines.splice(index, 1);
    }
    return lines.length !== before;
  });
}
