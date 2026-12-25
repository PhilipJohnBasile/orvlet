/**
 * Proposals to trim checked-in instruction files (row 1937, specs/instruction-audit.md "Trimming
 * proposals"). Pure: finds content the agent could derive from the codebase itself and proposes
 * removing it. Nothing here reads a file or writes one; the command shows each edit and asks first.
 *
 * Three kinds of derivable content, each checked against the repository the file sits in:
 *  - a directory tree (fenced block) whose entries exist in the repository;
 *  - a run of "`path` - description" bullets that map files or folders that exist;
 *  - a "Dependencies / Tech stack: a, b, c" line whose names are declared in package.json.
 */
export type TrimKind = "directory-tree" | "file-map" | "dependency-list";

export interface RepoProbe {
  /** True when a file or folder with this base name exists somewhere in the project. */
  hasName(name: string): boolean;
  /** True when this path (relative to the project root or to the file's folder) exists. */
  hasPath(path: string): boolean;
  /** Lower-case names declared in package.json dependencies, devDependencies and peerDependencies. */
  dependencies: ReadonlySet<string>;
}

export interface TrimProposal {
  kind: TrimKind;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  reason: string;
  /** The lines the edit removes. */
  removed: string[];
}

const TREE_GLYPH = /[├└│]/u;
const PRESENT_RATIO = 0.7;
const HEADING_WORDS = /\b(?:structure|layout|tree|directory|directories|folders?|organization|organisation|files|map)\b/iu;

function stripTreeLine(line: string): string {
  return line
    .replace(/[├└│─┬┴┼|`+\\-]+/gu, " ")
    .replace(/\s+(?:#|<-|←|—|–|-{1,2}\s).*$/u, "")
    .replace(/\s+\/\/.*$/u, "")
    .trim();
}

function treeEntryName(line: string): string | undefined {
  const cleaned = stripTreeLine(line).split(/\s+/u)[0] ?? "";
  const name = cleaned.replace(/\/+$/u, "");
  return /^[\w.@~-][\w.@~/-]*$/u.test(name) ? name.split("/").pop() : undefined;
}

function isFence(line: string): boolean {
  return /^\s*(?:```|~~~)/u.test(line);
}

function trimBlankEdges(lines: readonly string[], start: number, end: number): { start: number; end: number } {
  let from = start;
  let to = end;
  while (to + 1 < lines.length && lines[to + 1]!.trim() === "") to += 1;
  while (from > 0 && lines[from - 1]!.trim() === "" && to + 1 >= lines.length) from -= 1;
  return { start: from, end: to };
}

function withOwnHeading(lines: readonly string[], start: number, end: number): { start: number; end: number } {
  // A heading that only introduced the removed content goes with it.
  let previous = start - 1;
  while (previous >= 0 && lines[previous]!.trim() === "") previous -= 1;
  if (previous < 0 || !/^#{1,6}\s/u.test(lines[previous]!) || !HEADING_WORDS.test(lines[previous]!)) return { start, end };
  let next = end + 1;
  while (next < lines.length && lines[next]!.trim() === "") next += 1;
  if (next < lines.length && !/^#{1,6}\s/u.test(lines[next]!)) return { start, end };
  return { start: previous, end };
}

export function proposeTrims(text: string, probe: RepoProbe): TrimProposal[] {
  const lines = text.split(/\r?\n/u);
  const proposals: TrimProposal[] = [];
  const claimed = new Set<number>();
  const add = (kind: TrimKind, startIndex: number, endIndex: number, reason: string, extendHeading: boolean): void => {
    const heading = extendHeading ? withOwnHeading(lines, startIndex, endIndex) : { start: startIndex, end: endIndex };
    const edges = trimBlankEdges(lines, heading.start, heading.end);
    for (let index = edges.start; index <= edges.end; index += 1) if (claimed.has(index)) return;
    for (let index = edges.start; index <= edges.end; index += 1) claimed.add(index);
    proposals.push({ kind, startLine: edges.start + 1, endLine: edges.end + 1, reason, removed: lines.slice(edges.start, edges.end + 1) });
  };

  // Directory trees in fenced blocks.
  for (let index = 0; index < lines.length; index += 1) {
    if (!isFence(lines[index]!)) continue;
    let close = index + 1;
    while (close < lines.length && !isFence(lines[close]!)) close += 1;
    if (close >= lines.length) break;
    const body = lines.slice(index + 1, close).filter((line) => line.trim() !== "");
    const glyphs = body.filter((line) => TREE_GLYPH.test(line)).length;
    const folders = body.filter((line) => /^\s*[\w.@-]+\/\s*(?:#.*)?$/u.test(line)).length;
    if (glyphs >= 3 || folders >= 4) {
      const names = body.map(treeEntryName).filter((name): name is string => name !== undefined);
      const present = names.filter((name) => probe.hasName(name)).length;
      if (names.length >= 3 && present / names.length >= PRESENT_RATIO) {
        add("directory-tree", index, close, `A directory listing: ${present} of ${names.length} entries exist in the project, so the agent can list the folders itself.`, true);
      }
    }
    index = close;
  }

  // Runs of "`path` - description" bullets.
  const mapLine = /^\s*(?:[-*]\s+)?`([^`\s]+)`\s*(?:[:\-–—]|=>)\s*\S/u;
  for (let index = 0; index < lines.length; index += 1) {
    if (!mapLine.test(lines[index]!)) continue;
    let end = index;
    while (end + 1 < lines.length && mapLine.test(lines[end + 1]!)) end += 1;
    const paths = lines.slice(index, end + 1).map((line) => mapLine.exec(line)![1]!).filter((path) => /[/.]/u.test(path));
    if (paths.length >= 3) {
      const present = paths.filter((path) => probe.hasPath(path.replace(/^\.\//u, "")) || probe.hasName(path.replace(/\/+$/u, "").split("/").pop() ?? path)).length;
      if (present / paths.length >= PRESENT_RATIO) {
        add("file-map", index, end, `A map of files and folders: ${present} of ${paths.length} paths exist in the project; the agent can read the tree.`, true);
      }
    }
    index = end;
  }

  // "Dependencies: a, b, c" lines.
  const dependencyLine = /^\s*(?:[-*]\s+)?(?:\*\*)?(?:dependencies|tech stack|stack|libraries|built with|uses)(?:\*\*)?\s*:\s*(.+)$/iu;
  for (const [index, line] of lines.entries()) {
    const match = dependencyLine.exec(line);
    if (!match) continue;
    const names = match[1]!
      .split(/,|\band\b|;/iu)
      .map((name) => name.replace(/[`*_]/gu, "").replace(/\(.*?\)/gu, "").trim().toLowerCase())
      .filter(Boolean);
    if (names.length < 3) continue;
    const declared = names.filter((name) => probe.dependencies.has(name)).length;
    if (declared / names.length >= 0.8) {
      add("dependency-list", index, index, `Lists ${declared} of ${names.length} libraries that package.json already declares.`, false);
    }
  }

  return proposals.sort((left, right) => left.startLine - right.startLine);
}

/** The text without the proposed ranges (1-based, inclusive, non-overlapping). */
export function applyTrims(text: string, proposals: readonly Pick<TrimProposal, "startLine" | "endLine">[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/u);
  const drop = new Set<number>();
  for (const proposal of proposals) for (let line = proposal.startLine; line <= proposal.endLine; line += 1) drop.add(line - 1);
  return lines.filter((_, index) => !drop.has(index)).join(eol);
}

/** A readable diff of one file's proposals. */
export function formatTrimDiff(path: string, proposals: readonly TrimProposal[]): string {
  const out = [`--- ${path}`, `+++ ${path} (proposed)`];
  for (const proposal of proposals) {
    out.push(`@@ lines ${proposal.startLine}-${proposal.endLine}: ${proposal.reason}`);
    for (const line of proposal.removed) out.push(`-${line}`);
  }
  return out.join("\n");
}
