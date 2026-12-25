// Guards the file memory store applies before it reads or writes (specs/agent-memory.md, "Secret
// guard" and "Containment"): secret-shaped values are refused, index lines are matched by their link
// target only, and a memory file or the archive folder that is a symbolic link or a hard link is
// refused so a read or a write can never reach a file outside the memory folder.

import { join, relative, sep } from "node:path";
import type { FileSystemPort } from "@orvlet/contracts";
import { findSecretSpans } from "@orvlet/shared/privacy-filter";
import { SECRET_TOKEN_SHAPES } from "@orvlet/shared/secret-text-redaction";
import { findPersonalIdentifier } from "./sensitive.js";

export class MemoryStoreError extends Error {
  override readonly name = "MemoryStoreError";
}

/**
 * Secret shapes the shared privacy filter does not cover in free text: an inline assignment such as
 * `password=hunter2hunter2` or `token: glpat-…` (the value must contain a digit or a symbol, so
 * prose such as "password: required" is kept), and further well-known token prefixes.
 */
const MEMORY_SECRET_SHAPES: readonly RegExp[] = [
  /\b(?:pass(?:word|phrase)?|passwd|secret|client[_-]?secret|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|api[_-]?key|access[_-]?key|private[_-]?key)\s*[:=]\s*["'`]?(?=[^\s"'`]*[^\s"'`A-Za-z.,;:!?)])[^\s"'`]{6,}/iu,
  /\b(?:glpat|glptt|gldt)-[A-Za-z0-9_-]{12,}/u,
  /\bhf_[A-Za-z0-9]{20,}\b/u,
  /\bnpm_[A-Za-z0-9]{30,}\b/u,
  /\bpypi-[A-Za-z0-9_-]{30,}/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/u,
  /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/u,
];

/** Refuses text with secret-shaped values (specs/agent-memory.md, "Secret guard"). */
export function assertNoSecrets(texts: readonly string[]): void {
  for (const text of texts) {
    if (text && containsSecret(text)) {
      throw new MemoryStoreError(
        "This memory contains what looks like a secret (a key, token, password or credential). Memories are stored as plain files; save it without the secret value.",
      );
    }
  }
}

/**
 * Government ID numbers and financial account numbers are never saved, whatever the user's
 * settings (specs/memory-sensitive-topics.md).
 */
export function assertNoPersonalIdentifiers(texts: readonly string[]): void {
  for (const text of texts) {
    const kind = text ? findPersonalIdentifier(text) : undefined;
    if (kind) {
      throw new MemoryStoreError(
        `This memory contains what looks like a ${kind}. Memory never saves government ID numbers or financial account numbers; save it without the number.`,
      );
    }
  }
}

export function containsSecret(text: string): boolean {
  if (findSecretSpans(text).length > 0) return true;
  for (const shape of [...SECRET_TOKEN_SHAPES, ...MEMORY_SECRET_SHAPES]) {
    shape.lastIndex = 0;
    const matched = shape.test(text);
    shape.lastIndex = 0;
    if (matched) return true;
  }
  return false;
}

/** Index descriptions are one line: every run of whitespace, newlines included, becomes one space. */
export function collapseDescription(description: string): string {
  return description.trim().replace(/\s+/gu, " ");
}

export const MEMORY_BODY_MAX_CHARS = 16_000;
export const MEMORY_DESCRIPTION_MAX_CHARS = 300;

/** A memory's one-line description, collapsed; refused when empty or too long. */
export function validMemoryDescription(description: string): string {
  const collapsed = collapseDescription(description);
  if (!collapsed) throw new MemoryStoreError("A memory needs a one-line description.");
  if (collapsed.length > MEMORY_DESCRIPTION_MAX_CHARS) {
    throw new MemoryStoreError(`Keep the description under ${MEMORY_DESCRIPTION_MAX_CHARS} characters.`);
  }
  return collapsed;
}

/** A memory's text, trimmed; refused when too long (and, for a new memory, when empty). */
export function validMemoryBody(body: string, options: { required?: boolean } = {}): string {
  const trimmed = body.trim();
  if (options.required && !trimmed) throw new MemoryStoreError("A memory needs content.");
  if (trimmed.length > MEMORY_BODY_MAX_CHARS) {
    throw new MemoryStoreError(`A memory holds at most ${MEMORY_BODY_MAX_CHARS} characters; save one fact per memory.`);
  }
  return trimmed;
}

/**
 * True when an index line links to `<name>.md` (optionally `./<name>.md` or `<name>.md#anchor`).
 * Only the link target counts; a description that merely mentions the file does not.
 */
export function linksMemory(line: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^\\s*(?:[-*+]\\s+)?\\[[^\\]\\n]*\\]\\((?:\\./)?${escaped}\\.md(?:#[^)\\s]*)?\\)`, "u").test(line);
}

const INDEX_LINK = /^\s*(?:[-*+]\s+)?\[[^\]\n]*\]\((?:\.\/)?([^)#\s/]+)\.md(?:#[^)\s]*)?\)/u;

/** The memory name an index line links (the same rule as `linksMemory`), or undefined. */
export function linkedMemoryName(line: string): string | undefined {
  return INDEX_LINK.exec(line)?.[1];
}

/**
 * Refuses a path inside the memory folder that resolves elsewhere: a symbolic link (the file or any
 * folder on the way, such as a linked `archive/`) or a hard-linked file. A missing path passes.
 */
export async function assertContainedPath(
  fileSystem: FileSystemPort,
  rootDir: string,
  path: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const rootReal = (await statOptional(fileSystem, rootDir, signal))?.realPath ?? rootDir;
  const rel = relative(rootDir, path);
  if (rel.startsWith("..") || rel.split(sep).includes("..")) {
    throw new MemoryStoreError(`${path} is outside the memory folder.`);
  }
  // Check every existing component so a linked folder is refused even before its file exists.
  const parts = rel.split(sep).filter(Boolean);
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const partial = join(rootDir, ...parts.slice(0, depth));
    const info = await statOptional(fileSystem, partial, signal);
    if (!info) return;
    const expected = join(rootReal, ...parts.slice(0, depth));
    if (info.realPath !== undefined && info.realPath !== expected) {
      throw new MemoryStoreError(
        `${parts.slice(0, depth).join("/")} in the memory folder is a link to somewhere else; memories only read and write plain files inside the folder.`,
      );
    }
    if (info.kind === "file" && info.linkCount !== undefined && info.linkCount > 1) {
      throw new MemoryStoreError(
        `${parts.slice(0, depth).join("/")} in the memory folder is a hard link; memories only read and write plain files inside the folder.`,
      );
    }
  }
}

async function statOptional(fileSystem: FileSystemPort, path: string, signal: AbortSignal | undefined) {
  try {
    return await fileSystem.stat({ path }, { signal });
  } catch {
    return undefined;
  }
}
