/**
 * Glob matching for scoped rules (specs/config-inheritance.md, "Scoped rules").
 *
 * Pure: no file system access. Paths are workspace-relative with forward slashes.
 *
 * Semantics (gitignore-like, the common reading of Cursor `globs` and Copilot `applyTo`):
 * - `*` matches within one path segment, `?` one character, `[abc]` a character class,
 *   `{a,b}` alternatives, `**` any number of segments.
 * - A pattern without a `/` (other than a trailing one) matches the file name in any directory,
 *   so `*.py` matches `src/app/main.py`.
 * - A leading `./` or `/` anchors the pattern at the workspace root.
 */

const MAX_PATTERN_LENGTH = 512;
const MAX_BRACE_EXPANSIONS = 64;

function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open < 0) return [pattern];
  let depth = 0;
  for (let index = open; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const body = pattern.slice(open + 1, index);
        const alternatives: string[] = [];
        let level = 0;
        let start = 0;
        for (let cursor = 0; cursor < body.length; cursor += 1) {
          if (body[cursor] === "{") level += 1;
          else if (body[cursor] === "}") level -= 1;
          else if (body[cursor] === "," && level === 0) {
            alternatives.push(body.slice(start, cursor));
            start = cursor + 1;
          }
        }
        alternatives.push(body.slice(start));
        const prefix = pattern.slice(0, open);
        const suffix = pattern.slice(index + 1);
        const expanded: string[] = [];
        for (const alternative of alternatives) {
          for (const rest of expandBraces(`${prefix}${alternative}${suffix}`)) {
            expanded.push(rest);
            if (expanded.length >= MAX_BRACE_EXPANSIONS) return expanded;
          }
        }
        return expanded;
      }
    }
  }
  // Unbalanced braces are literal.
  return [pattern];
}

function escapeRegExpChar(char: string): string {
  return /[.+^$()|\\{}]/u.test(char) ? `\\${char}` : char;
}

function segmentPatternToRegExpSource(pattern: string): string {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        const atSegmentStart = index === 0 || pattern[index - 1] === "/";
        const followedBySlash = pattern[index + 2] === "/";
        const atEnd = index + 2 === pattern.length;
        if (atSegmentStart && followedBySlash) {
          source += "(?:[^/]*/)*";
          index += 2;
          continue;
        }
        if (atSegmentStart && atEnd) {
          source += ".*";
          index += 1;
          continue;
        }
        source += "[^/]*";
        index += 1;
        continue;
      }
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    if (char === "[") {
      const close = pattern.indexOf("]", index + 2);
      if (close > index) {
        let body = pattern.slice(index + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        source += `[${body.replace(/\\/gu, "\\\\")}]`;
        index = close;
        continue;
      }
      source += "\\[";
      continue;
    }
    source += escapeRegExpChar(char);
  }
  return source;
}

export interface CompiledGlob {
  readonly pattern: string;
  matches(relativePath: string): boolean;
}

/** Normalizes a workspace-relative path: forward slashes, no leading `./` or `/`. */
export function normalizeRelativePath(path: string): string {
  let normalized = path.replace(/\\/gu, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized.replace(/^\/+/u, "");
}

/** Compiles one glob pattern. Returns null for an empty or oversized pattern. */
export function compileGlob(rawPattern: string): CompiledGlob | null {
  const trimmed = rawPattern.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LENGTH) return null;
  const regexps: RegExp[] = [];
  for (const expanded of expandBraces(trimmed)) {
    let pattern = expanded.replace(/\\/gu, "/");
    const anchored = pattern.startsWith("/") || pattern.startsWith("./");
    pattern = normalizeRelativePath(pattern);
    if (pattern.endsWith("/")) pattern = `${pattern}**`;
    if (!pattern) continue;
    const basenameOnly = !anchored && !pattern.includes("/");
    const body = segmentPatternToRegExpSource(pattern);
    regexps.push(new RegExp(basenameOnly ? `^(?:[^/]*/)*${body}$` : `^${body}$`, "u"));
  }
  if (regexps.length === 0) return null;
  return {
    pattern: trimmed,
    matches(relativePath: string): boolean {
      const normalized = normalizeRelativePath(relativePath);
      if (!normalized || normalized.startsWith("../")) return false;
      return regexps.some((regexp) => regexp.test(normalized));
    },
  };
}

/**
 * Splits a Cursor-style `globs` value (a comma-separated string or a list) into patterns. Commas
 * inside braces are kept, so `*.{ts,tsx}` stays one pattern.
 */
export function splitGlobList(value: unknown): string[] {
  const parts: string[] = [];
  const pushSplit = (text: string) => {
    let depth = 0;
    let start = 0;
    for (let index = 0; index < text.length; index += 1) {
      const char = text[index];
      if (char === "{") depth += 1;
      else if (char === "}") depth = Math.max(0, depth - 1);
      else if (char === "," && depth === 0) {
        parts.push(text.slice(start, index));
        start = index + 1;
      }
    }
    parts.push(text.slice(start));
  };
  if (typeof value === "string") pushSplit(value);
  else if (Array.isArray(value)) {
    for (const entry of value) if (typeof entry === "string") pushSplit(entry);
  }
  return parts
    .map((part) => part.trim().replace(/^["']|["']$/gu, ""))
    .filter((part) => part.length > 0 && part.length <= MAX_PATTERN_LENGTH);
}

/** True when any of `patterns` matches `relativePath`. Invalid patterns never match. */
export function matchesAnyGlob(patterns: readonly string[], relativePath: string): boolean {
  return patterns.some((pattern) => compileGlob(pattern)?.matches(relativePath) === true);
}

// Patterns that mean "every file": `*`, `**` and `**` followed by `/*`.
export function isMatchAllGlob(pattern: string): boolean {
  const normalized = normalizeRelativePath(pattern.trim());
  return normalized === "*" || normalized === "**" || normalized === "**/*";
}
