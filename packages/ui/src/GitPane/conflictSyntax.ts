// Syntax-aware conflict analysis for the conflict view (specs/merge-conflicts.md, "Syntax-aware
// conflict analysis"). Pure: builds the resolved texts to parse and classifies the parse results.
// The parsing itself is a real Tree-sitter parse in the editor's worker (or in Node in tests).
import { splitConflictLines, type GitConflictHunk } from "@orvlet/shared";
import type { SyntaxDeclaration, SyntaxOutline, SyntaxOutlineRange } from "@/file-editor/codemirror/treeSitterSyntaxOutline.js";
import type { SyntaxAnalysisText } from "@/file-editor/codemirror/treeSitterProtocol.js";

export const CONFLICT_SYNTAX_MAX_HUNKS = 20;
export const CONFLICT_SYNTAX_MAX_BYTES = 512 * 1024;

export type ConflictCandidate = "ours" | "theirs" | "both";

export interface ResolvedText {
  text: string;
  /** Per hunk, the rows its resolution occupies in `text`. */
  ranges: SyntaxOutlineRange[];
}

/** Resolves every hunk with `pick`; other lines are kept as they are. */
export function resolveConflictText(
  content: string,
  hunks: readonly GitConflictHunk[],
  pick: (hunk: GitConflictHunk) => readonly string[],
): ResolvedText {
  const { lines, lineEnding, trailingNewline } = splitConflictLines(content);
  const out: string[] = [];
  const ranges: SyntaxOutlineRange[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    out.push(...lines.slice(cursor, hunk.startLine - 1));
    const chosen = pick(hunk);
    const start = out.length;
    out.push(...chosen);
    ranges.push([start, start + chosen.length - 1]);
    cursor = hunk.endLine;
  }
  out.push(...lines.slice(cursor));
  const joined = out.join(lineEnding);
  return { text: out.length > 0 && trailingNewline ? `${joined}${lineEnding}` : joined, ranges };
}

const candidateLines = (hunk: GitConflictHunk, candidate: ConflictCandidate): string[] =>
  candidate === "ours" ? hunk.ours : candidate === "theirs" ? hunk.theirs : [...hunk.ours, ...hunk.theirs];

/**
 * The texts to parse: every hunk as current, as incoming and (when every base is known) as base, and
 * for each hunk its incoming and both resolutions with the other hunks kept as current.
 */
export function buildConflictSyntaxTexts(content: string, hunks: readonly GitConflictHunk[]): SyntaxAnalysisText[] {
  const analyzed = hunks.slice(0, CONFLICT_SYNTAX_MAX_HUNKS);
  const texts: SyntaxAnalysisText[] = [];
  const add = (id: string, resolved: ResolvedText) => texts.push({ id, text: resolved.text, ranges: resolved.ranges });
  add("ours", resolveConflictText(content, analyzed, (hunk) => hunk.ours));
  add("theirs", resolveConflictText(content, analyzed, (hunk) => hunk.theirs));
  if (analyzed.every((hunk) => hunk.base !== null)) {
    add("base", resolveConflictText(content, analyzed, (hunk) => hunk.base ?? []));
  }
  for (const target of analyzed) {
    for (const candidate of ["theirs", "both"] as const) {
      add(
        `${candidate}:${target.index}`,
        resolveConflictText(content, analyzed, (hunk) => (hunk.index === target.index ? candidateLines(hunk, candidate) : hunk.ours)),
      );
    }
  }
  return texts;
}

export interface CandidateSyntax {
  candidate: ConflictCandidate;
  /** Syntax errors of this resolution beyond those of keeping every hunk as current. */
  addedErrors: number;
  /** 1-based line of the first syntax error in the resolved file, when there is one. */
  firstErrorLine: number | null;
}

export type ConflictSyntaxKind =
  | "same-change"
  | "current-only"
  | "incoming-only"
  | "same-declaration"
  | "different-declarations"
  | "outside-declarations";

export interface HunkSyntaxAnalysis {
  index: number;
  kind: ConflictSyntaxKind;
  summary: string;
  current: SyntaxDeclaration[];
  incoming: SyntaxDeclaration[];
  candidates: CandidateSyntax[];
}

const normalized = (lines: readonly string[]) => lines.join("\n").replace(/\s+/gu, " ").trim();

function listDeclarations(declarations: readonly SyntaxDeclaration[]): string {
  const paths = [...new Set(declarations.map((entry) => entry.path))];
  const shown = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

/** Classifies each hunk from the parse results of `buildConflictSyntaxTexts`. */
export function classifyConflictSyntax(
  hunks: readonly GitConflictHunk[],
  results: ReadonlyArray<SyntaxOutline & { id: string }>,
): HunkSyntaxAnalysis[] {
  const byId = new Map(results.map((result) => [result.id, result]));
  const ours = byId.get("ours");
  const theirs = byId.get("theirs");
  if (!ours || !theirs) return [];
  const baseline = ours.errorCount;
  const candidateOf = (candidate: ConflictCandidate, outline: SyntaxOutline | undefined): CandidateSyntax => ({
    candidate,
    addedErrors: outline ? Math.max(0, outline.errorCount - baseline) : 0,
    firstErrorLine: outline && outline.errorRows.length > 0 ? outline.errorRows[0]! + 1 : null,
  });
  return hunks.slice(0, CONFLICT_SYNTAX_MAX_HUNKS).map((hunk, position) => {
    const current = ours.ranges[position] ?? [];
    const incoming = theirs.ranges[position] ?? [];
    const candidates = [
      candidateOf("ours", ours),
      candidateOf("theirs", byId.get(`theirs:${hunk.index}`)),
      candidateOf("both", byId.get(`both:${hunk.index}`)),
    ];
    let kind: ConflictSyntaxKind;
    let summary: string;
    const shared = current.filter((entry) => incoming.some((other) => other.path === entry.path));
    if (normalized(hunk.ours) === normalized(hunk.theirs)) {
      kind = "same-change";
      summary = "Both sides make the same change; only whitespace differs.";
    } else if (hunk.base && normalized(hunk.theirs) === normalized(hunk.base)) {
      kind = "current-only";
      summary = "Only the current side changed this code; the incoming side kept the base.";
    } else if (hunk.base && normalized(hunk.ours) === normalized(hunk.base)) {
      kind = "incoming-only";
      summary = "Only the incoming side changed this code; the current side kept the base.";
    } else if (shared.length > 0) {
      kind = "same-declaration";
      summary = `Both sides change ${listDeclarations(shared)}. Choose one side or edit the result.`;
    } else if (current.length > 0 || incoming.length > 0) {
      kind = "different-declarations";
      const both = candidates[2]!;
      summary = `The sides change different declarations (current: ${listDeclarations(current) || "none"}; incoming: ${listDeclarations(incoming) || "none"}).${both.addedErrors === 0 ? " Accept both keeps both and parses." : ""}`;
    } else {
      kind = "outside-declarations";
      summary = "The conflict is outside any declaration (for example imports or top-level statements).";
    }
    return { index: hunk.index, kind, summary, current, incoming, candidates };
  });
}

/** The resolved lines of one hunk with up to `context` lines around them, for the preview. */
export function previewResolution(
  content: string,
  hunks: readonly GitConflictHunk[],
  index: number,
  candidate: ConflictCandidate,
  context = 3,
): { startLine: number; lines: string[]; resolvedFrom: number; resolvedTo: number } | null {
  const target = hunks.find((hunk) => hunk.index === index);
  if (!target) return null;
  const resolved = resolveConflictText(content, hunks, (hunk) =>
    hunk.index === index ? candidateLines(hunk, candidate) : hunk.ours,
  );
  const range = resolved.ranges[hunks.indexOf(target)]!;
  const { lines } = splitConflictLines(resolved.text);
  const from = Math.max(0, range[0] - context);
  const to = Math.min(lines.length - 1, Math.max(range[1], range[0] - 1) + context);
  return {
    startLine: from + 1,
    lines: lines.slice(from, to + 1),
    resolvedFrom: range[0] - from,
    resolvedTo: range[1] - from,
  };
}
