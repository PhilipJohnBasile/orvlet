// Masked copies of credential files for sandboxed commands (specs/command-sandbox.md, "Credential
// masking"; row 1809). The sandbox refuses the real file; the command gets a copy in which the
// secret is replaced by a sentinel: the whole file, or only the spans a pattern matches. JSON Web
// Tokens are always replaced by a sentinel token of the same shape (three parts), so a parser
// still accepts the file. Pure: no file system or process access.

import { isAbsoluteRulePath, normalizePosixPath } from "./deny-read-rules.js";

export const MAX_MASKED_FILE_ENTRIES = 16;
export const MAX_MASKED_FILE_SPANS = 8;
/** A file larger than this is masked as a whole, whatever its spans. */
export const MASKED_FILE_MAX_BYTES = 1024 * 1024;

export const MASKED_SENTINEL = "orvlet-masked-credential";
/** A JSON Web Token of the right shape: header `{"alg":"none","typ":"JWT"}`, payload `{"masked":true}`. */
export const MASKED_JWT_SENTINEL = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJtYXNrZWQiOnRydWV9.orvlet-masked";

export interface MaskedFileEntry {
  /** One file: absolute, or below the home folder (`~/...`). */
  path: string;
  /** Regular expressions (flags `gu`) whose matches are replaced; absent masks the whole file. */
  spans?: string[];
}

/** Why a path cannot be masked, or undefined when it is valid. */
export function maskedFilePathProblem(path: string): string | undefined {
  const value = path.trim();
  if (value.length === 0) return "is empty";
  if (value.length > 1024) return "is longer than 1024 characters";
  if (/[\0\n\r]/u.test(value)) return "contains a control character";
  if (/[*?[\]{}]/u.test(value)) return "must name one file exactly (no wildcards)";
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    if (value.length <= 2) return "must name a file below your home folder";
    return value.split(/[\\/]/u).includes("..") ? "must not contain .." : undefined;
  }
  if (value.startsWith("~")) return "must start with ~/ to name a file below your home folder";
  if (!isAbsoluteRulePath(value)) return "must be an absolute path or start with ~/";
  if (value.split(/[\\/]/u).includes("..")) return "must not contain ..";
  if (value === "/" || /^[A-Za-z]:[\\/]+$/u.test(value)) return "must name a file";
  return undefined;
}

/** Why a span pattern cannot be used, or undefined. */
export function maskedSpanProblem(pattern: string): string | undefined {
  if (pattern.length === 0) return "is empty";
  if (pattern.length > 200) return "is longer than 200 characters";
  try {
    const compiled = new RegExp(pattern, "gu");
    if (compiled.test("")) return "matches the empty text";
  } catch {
    return "is not a valid regular expression";
  }
  return undefined;
}

export function maskedFileEntryProblem(entry: MaskedFileEntry): string | undefined {
  const path = maskedFilePathProblem(entry.path);
  if (path) return `path ${path}`;
  if ((entry.spans?.length ?? 0) > MAX_MASKED_FILE_SPANS) return `has more than ${MAX_MASKED_FILE_SPANS} patterns`;
  for (const span of entry.spans ?? []) {
    const problem = maskedSpanProblem(span);
    if (problem) return `pattern "${span}" ${problem}`;
  }
  return undefined;
}

/** The absolute normalized path of an entry (`~/` expanded). */
export function resolveMaskedFilePath(path: string, homeDir: string): string {
  const value = path.trim();
  const expanded = value.startsWith("~/") || value.startsWith("~\\") ? `${homeDir}/${value.slice(2)}` : value;
  return normalizePosixPath(expanded);
}

const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/gu;

/**
 * The masked content of a credential file: every JSON Web Token becomes the sentinel token, then
 * each span match becomes the sentinel; without spans (or when the file is too large to follow)
 * the whole content is the sentinel.
 */
export function maskCredentialContent(content: string, spans: readonly string[] | undefined): string {
  if (!spans || spans.length === 0 || content.length > MASKED_FILE_MAX_BYTES) return `${MASKED_SENTINEL}\n`;
  let masked = content.replace(JWT, MASKED_JWT_SENTINEL);
  for (const span of spans) {
    if (maskedSpanProblem(span)) continue;
    masked = masked.replace(new RegExp(span, "gu"), (match) => (match === MASKED_JWT_SENTINEL ? match : MASKED_SENTINEL));
  }
  return masked;
}

/** Entries of the same path merged: their patterns together; a whole-file entry wins. */
export function mergeMaskedFileEntries(entries: readonly MaskedFileEntry[] | undefined, homeDir: string): MaskedFileEntry[] {
  const byPath = new Map<string, MaskedFileEntry>();
  for (const entry of entries ?? []) {
    if (maskedFileEntryProblem(entry)) continue;
    const path = resolveMaskedFilePath(entry.path, homeDir);
    const current = byPath.get(path);
    if (!current) {
      byPath.set(path, { path, ...(entry.spans?.length ? { spans: [...entry.spans] } : {}) });
    } else if (!entry.spans?.length || !current.spans) {
      byPath.set(path, { path });
    } else {
      byPath.set(path, { path, spans: [...new Set([...current.spans, ...entry.spans])].slice(0, MAX_MASKED_FILE_SPANS) });
    }
  }
  return [...byPath.values()];
}
