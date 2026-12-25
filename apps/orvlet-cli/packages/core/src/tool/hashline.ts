// Hashline anchors (specs/hashline-edits.md): `<line>:<hash>|<content>` in Read and the anchor
// resolution HashlineEdit uses. Pure.
import { diffArrays } from "diff";

const HASH_SPACE = 36 ** 3;
/** Furthest a line may have moved for the nearest-hash fallback. */
export const HASHLINE_DRIFT_WINDOW = 200;

/** Three base-36 characters from FNV-1a (32-bit) of the line without its line ending. */
export function hashLine(line: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    // UTF-16 code units, low byte then high byte, so every character contributes.
    hash ^= code & 0xff;
    hash = Math.imul(hash, 0x01000193);
    hash ^= code >>> 8;
    hash = Math.imul(hash, 0x01000193);
  }
  return ((hash >>> 0) % HASH_SPACE).toString(36).padStart(3, "0");
}

export function formatHashline(lineNumber: number, line: string): string {
  return `${lineNumber}:${hashLine(line)}|${line}`;
}

/** The hashline view of `content` whose first line is `startLine`. */
export function formatHashlines(content: string, startLine: number): string {
  return content
    .split(/\r?\n/u)
    .map((line, index) => formatHashline(index + startLine, line))
    .join("\n");
}

/** A content line that repeats a hashline prefix (the model copied the display). */
export const HASHLINE_PREFIX = /^\s*\d+:[0-9a-z]{3}\|/u;

export interface ParsedAnchor {
  line: number;
  hash: string;
  text: string;
}

export function parseAnchor(text: string): ParsedAnchor | null {
  const match = /^\s*(\d+):([0-9a-z]{3})\s*$/u.exec(text);
  if (!match) return null;
  const line = Number(match[1]);
  return line >= 1 ? { line, hash: match[2]!, text: `${line}:${match[2]}` } : null;
}

/** What the model saw: the lines of a Read of the file, starting at `startLine` (1-based). */
export interface HashlineSnapshot {
  lines: readonly string[];
  startLine: number;
}

export type AnchorResolution =
  | { ok: true; line: number; moved: boolean }
  | { ok: false; reason: "changed" | "ambiguous" | "not-found"; message: string };

/** Maps snapshot line indexes to current line indexes for lines that are unchanged. */
function alignSnapshot(snapshot: readonly string[], current: readonly string[]): Map<number, number> {
  const mapping = new Map<number, number>();
  let left = 0;
  let right = 0;
  for (const part of diffArrays(snapshot as string[], current as string[])) {
    const count = part.count ?? part.value.length;
    if (part.added) right += count;
    else if (part.removed) left += count;
    else {
      for (let offset = 0; offset < count; offset += 1) mapping.set(left + offset, right + offset);
      left += count;
      right += count;
    }
  }
  return mapping;
}

/**
 * Resolves anchors against the current lines (specs/hashline-edits.md, "Anchor resolution"):
 * the named line when it still has the hash; otherwise the newest snapshot whose named line has the
 * hash, followed through the alignment (rejected when that line changed); otherwise the nearest
 * line with the hash.
 */
export function createAnchorResolver(current: readonly string[], snapshots: readonly HashlineSnapshot[]) {
  const hashes = current.map(hashLine);
  const alignments = new Map<HashlineSnapshot, Map<number, number>>();
  return (anchor: ParsedAnchor): AnchorResolution => {
    if (anchor.line <= current.length && hashes[anchor.line - 1] === anchor.hash) {
      return { ok: true, line: anchor.line, moved: false };
    }
    for (const snapshot of snapshots) {
      const snapshotIndex = anchor.line - snapshot.startLine;
      if (snapshotIndex < 0 || snapshotIndex >= snapshot.lines.length) continue;
      if (hashLine(snapshot.lines[snapshotIndex]!) !== anchor.hash) continue;
      let alignment = alignments.get(snapshot);
      if (!alignment) {
        alignment = alignSnapshot(snapshot.lines, current);
        alignments.set(snapshot, alignment);
      }
      const mapped = alignment.get(snapshotIndex);
      if (mapped === undefined) {
        return { ok: false, reason: "changed", message: `Line ${anchor.text} changed or was removed since you read it.` };
      }
      return { ok: true, line: mapped + 1, moved: mapped + 1 !== anchor.line };
    }
    let best: number[] = [];
    let bestDistance = Number.POSITIVE_INFINITY;
    const from = Math.max(0, anchor.line - 1 - HASHLINE_DRIFT_WINDOW);
    const to = Math.min(current.length - 1, anchor.line - 1 + HASHLINE_DRIFT_WINDOW);
    for (let index = from; index <= to; index += 1) {
      if (hashes[index] !== anchor.hash) continue;
      const distance = Math.abs(index + 1 - anchor.line);
      if (distance < bestDistance) {
        best = [index];
        bestDistance = distance;
      } else if (distance === bestDistance) best.push(index);
    }
    if (best.length === 1) return { ok: true, line: best[0]! + 1, moved: true };
    if (best.length > 1) {
      return { ok: false, reason: "ambiguous", message: `Line ${anchor.text} matches lines ${best.map((index) => index + 1).join(" and ")} equally; Read the file again.` };
    }
    return { ok: false, reason: "not-found", message: `No line matches ${anchor.text}; it changed or was removed. Read the file again.` };
  };
}
