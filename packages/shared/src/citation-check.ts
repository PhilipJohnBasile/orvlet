/**
 * Citation check (specs/citation-check.md): finds the `file:line` references and code quotes in an
 * agent's answer and judges each against the text of the cited file. Pure: no file system access;
 * the runtime reads the files and passes their lines in.
 */
import { z } from "zod";
import { knowledgeCitationSourceSchema } from "./knowledge-citation.js";
export * from "./knowledge-citation.js";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

/** Agent protocol request that checks one assistant message of a session. */
export const CITATION_CHECK_METHOD = "session/checkCitations";
export const CITATION_CHECK_MAX_ITEMS = 64;
export const CITATION_CHECK_MAX_TEXT_CHARS = 200_000;
export const CITATION_CHECK_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const CITATION_CHECK_QUOTE_EXCERPT_CHARS = 300;
/** A quote found within this many lines of the cited line is at the cited place. */
export const CITATION_CHECK_LINE_TOLERANCE = 3;
const MAX_LINE = 10_000_000;
const MIN_QUOTE_CHARS = 8;

export const citationCheckParamsSchema = z
  .object({
    workspace: orvletWorkspaceRefSchema,
    sessionId: z.string().min(1).max(200),
    messageId: z.string().min(1).max(200).optional(),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    /** The answer as the conversation shows it; the latest assistant message containing it is checked. */
    answerText: z.string().min(1).max(CITATION_CHECK_MAX_TEXT_CHARS).optional(),
  })
  .strict();
export type CitationCheckParams = z.infer<typeof citationCheckParamsSchema>;

export const citationCheckStatusSchema = z.enum(["verified", "changed", "not-found"]);
export type CitationCheckStatus = z.infer<typeof citationCheckStatusSchema>;

export const citationCheckItemSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["reference", "quote", "knowledge"]),
    knowledgeSource: knowledgeCitationSourceSchema.optional(),
    page: z.number().int().positive().optional(),
    path: z.string().optional(),
    resolvedPath: z.string().optional(),
    line: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    quote: z.string().optional(),
    status: citationCheckStatusSchema,
    detail: z.string(),
    actualLine: z.number().int().positive().optional(),
  })
  .strict();
export type CitationCheckItem = z.infer<typeof citationCheckItemSchema>;

export const citationCheckResultSchema = z
  .object({
    version: z.literal(1),
    messageId: z.string(),
    answerRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    checkedAt: z.number(),
    citations: z.array(citationCheckItemSchema),
    counts: z.object({ verified: z.number().int(), changed: z.number().int(), notFound: z.number().int() }).strict(),
    truncated: z.boolean(),
  })
  .strict();
export type CitationCheckResult = z.infer<typeof citationCheckResultSchema>;

// ---------------------------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------------------------

export interface ExtractedReference {
  path: string;
  line: number;
  endLine?: number;
}

export type ExtractedCitation =
  | { kind: "reference"; reference: ExtractedReference }
  | { kind: "quote"; reference?: ExtractedReference; quote: string };

const PATH_BODY = String.raw`(?:~?\/)?(?:\.{1,2}\/)*\.?[A-Za-z0-9_@+][A-Za-z0-9_./@+-]*`;
const REFERENCE_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z0-9_./@+~-])(${PATH_BODY})(?::(\d+)(?:\s?[-–]\s?(\d+))?(?::\d+)?|#L(\d+)(?:-L?(\d+))?)(?![\d])`,
  "gu",
);
const INFO_LINE_FIRST = /^(\d+):(\d+):(\S+)$/u;
const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/u;
const INLINE_CODE = /`([^`\n]+)`/gu;
const NOT_QUOTE_LANGUAGES = new Set([
  "bash",
  "sh",
  "shell",
  "zsh",
  "console",
  "terminal",
  "text",
  "txt",
  "plaintext",
  "output",
  "log",
  "diff",
  "patch",
]);
const ELLIPSIS_LINE = /^(?:(?:\/\/|#|--|\/\*|\*)\s*)?(?:\.\.\.|…)(?:\s*\*\/)?$/u;

function lineNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 && value <= MAX_LINE ? value : undefined;
}

function isPathLike(path: string): boolean {
  if (path.startsWith("~")) return false;
  const trimmed = path.replace(/[.]+$/u, "");
  return trimmed.includes("/") || /\.[A-Za-z0-9]{1,10}$/u.test(trimmed);
}

function makeReference(path: string, start: number | undefined, end: number | undefined): ExtractedReference | undefined {
  const cleanPath = path.replace(/[.]+$/u, "");
  if (!start || !isPathLike(cleanPath)) return undefined;
  if (end !== undefined && end !== start) {
    return { path: cleanPath, line: Math.min(start, end), endLine: Math.max(start, end) };
  }
  return { path: cleanPath, line: start };
}

/** The references on one line of text, in order. URLs with a scheme are skipped. */
export function findReferences(text: string): ExtractedReference[] {
  const found: ExtractedReference[] = [];
  for (const match of text.matchAll(REFERENCE_PATTERN)) {
    const index = match.index ?? 0;
    if (/[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*$/u.test(text.slice(Math.max(0, index - 200), index))) continue;
    const reference = makeReference(match[1]!, lineNumber(match[2] ?? match[4]), lineNumber(match[3] ?? match[5]));
    if (reference) found.push(reference);
  }
  return found;
}

function referenceFromInfo(info: string): ExtractedReference | undefined {
  for (const token of info.trim().split(/\s+/u)) {
    const first = INFO_LINE_FIRST.exec(token);
    if (first) {
      const reference = makeReference(first[3]!, lineNumber(first[1]), lineNumber(first[2]));
      if (reference) return reference;
    }
    const [inToken] = findReferences(token);
    if (inToken) return inToken;
  }
  return undefined;
}

function quoteCharacters(text: string): number {
  return text.replace(/\s+/gu, "").length;
}

function isInlineQuote(span: string): boolean {
  return span.length >= MIN_QUOTE_CHARS && /[\s()=;{}<>]/u.test(span) && findReferences(span).length === 0;
}

type Segment =
  | { kind: "line"; text: string }
  | { kind: "block"; language: string; info: string; body: string };

function segments(text: string): Segment[] {
  const out: Segment[] = [];
  const lines = text.split(/\r?\n/u);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const fence = FENCE.exec(line);
    if (!fence) {
      out.push({ kind: "line", text: line });
      index += 1;
      continue;
    }
    const marker = fence[1]!;
    const info = fence[2]!.trim();
    const body: string[] = [];
    index += 1;
    while (index < lines.length) {
      const inner = lines[index]!;
      const close = FENCE.exec(inner);
      if (close && close[1]![0] === marker[0] && close[1]!.length >= marker.length && close[2]!.trim() === "") break;
      body.push(inner);
      index += 1;
    }
    index += 1;
    const language = (info.split(/\s+/u)[0] ?? "").toLowerCase();
    out.push({ kind: "block", language, info, body: body.join("\n") });
  }
  return out;
}

/** Citations of an answer in order, at most {@link CITATION_CHECK_MAX_ITEMS}. */
export function extractCitations(answer: string): { citations: ExtractedCitation[]; truncated: boolean } {
  const truncatedText = answer.length > CITATION_CHECK_MAX_TEXT_CHARS;
  const parts = segments(truncatedText ? answer.slice(0, CITATION_CHECK_MAX_TEXT_CHARS) : answer);
  const citations: ExtractedCitation[] = [];
  // The last emitted reference citation of the nearest non-blank line before a block.
  let previousLine: { references: number[] } | null = null;
  for (const part of parts) {
    if (part.kind === "line") {
      if (!part.text.trim()) continue;
      const references = findReferences(part.text);
      const inline = [...part.text.matchAll(INLINE_CODE)].map((match) => match[1]!).filter(isInlineQuote);
      const emitted: number[] = [];
      if (references.length === 1 && inline.length > 0) {
        for (const quote of inline) citations.push({ kind: "quote", reference: references[0]!, quote });
      } else {
        for (const reference of references) {
          emitted.push(citations.length);
          citations.push({ kind: "reference", reference });
        }
      }
      previousLine = { references: emitted };
      continue;
    }
    const quote = part.body;
    const usable = quoteCharacters(quote) >= MIN_QUOTE_CHARS && !NOT_QUOTE_LANGUAGES.has(part.language);
    if (usable) {
      const fromInfo = referenceFromInfo(part.info);
      if (fromInfo) {
        citations.push({ kind: "quote", reference: fromInfo, quote });
      } else if (previousLine && previousLine.references.length === 1) {
        // The block quotes the one reference of the line before it: one quote item replaces it.
        const index = previousLine.references[0]!;
        const reference = (citations[index] as { reference: ExtractedReference }).reference;
        citations[index] = { kind: "quote", reference, quote };
      } else {
        citations.push({ kind: "quote", quote });
      }
    }
    previousLine = null;
  }
  // Per specs/citation-check.md ("Quotes"): an unattached fenced block is checked only against
  // the files the answer references; with no referenced file it is illustrative code, not a citation.
  const hasReference = citations.some((citation) => citation.reference !== undefined);
  const resolved = hasReference ? citations : [];
  const limited = resolved.length > CITATION_CHECK_MAX_ITEMS;
  return {
    citations: limited ? resolved.slice(0, CITATION_CHECK_MAX_ITEMS) : resolved,
    truncated: truncatedText || limited,
  };
}

// ---------------------------------------------------------------------------------------------
// Judging
// ---------------------------------------------------------------------------------------------

/** A file as the runtime found it. */
export type CitationFile =
  | { ok: true; resolvedPath: string; lines: string[] }
  | { ok: false; detail: string };

function normalize(line: string): string {
  return line.trim().replace(/\s+/gu, " ");
}

/** The quote as chunks of normalized non-blank lines, split at elision lines (`...`, `// …`). */
function quoteChunks(quote: string): string[][] {
  const chunks: string[][] = [[]];
  for (const raw of quote.split(/\r?\n/u)) {
    const line = normalize(raw);
    if (!line) continue;
    if (ELLIPSIS_LINE.test(line)) {
      if (chunks.at(-1)!.length > 0) chunks.push([]);
      continue;
    }
    chunks.at(-1)!.push(line);
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

/** 1-based line numbers where the whole quote occurs (its chunks in order). */
export function findQuote(lines: readonly string[], quote: string): number[] {
  const chunks = quoteChunks(quote);
  if (chunks.length === 0) return [];
  const numbered: Array<{ line: number; text: string }> = [];
  lines.forEach((text, index) => {
    const value = normalize(text);
    if (value) numbered.push({ line: index + 1, text: value });
  });
  const matchesAt = (position: number, chunk: string[]): boolean => {
    if (position + chunk.length > numbered.length) return false;
    if (chunk.length === 1) return numbered[position]!.text.includes(chunk[0]!);
    return chunk.every((expected, offset) => {
      const actual = numbered[position + offset]!.text;
      // The first and last lines of a multi-line quote may be partial lines.
      if (offset === 0) return actual.endsWith(expected) || actual === expected;
      if (offset === chunk.length - 1) return actual.startsWith(expected) || actual === expected;
      return actual === expected;
    });
  };
  const starts: number[] = [];
  for (let position = 0; position < numbered.length; position += 1) {
    if (!matchesAt(position, chunks[0]!)) continue;
    let cursor = position + chunks[0]!.length;
    let complete = true;
    for (const chunk of chunks.slice(1)) {
      let found = -1;
      for (let next = cursor; next < numbered.length; next += 1) {
        if (matchesAt(next, chunk)) {
          found = next;
          break;
        }
      }
      if (found < 0) {
        complete = false;
        break;
      }
      cursor = found + chunk.length;
    }
    if (complete) starts.push(numbered[position]!.line);
  }
  return starts;
}

function excerpt(quote: string): string {
  const text = quote.trim();
  return text.length > CITATION_CHECK_QUOTE_EXCERPT_CHARS ? `${text.slice(0, CITATION_CHECK_QUOTE_EXCERPT_CHARS - 1)}…` : text;
}

function lineWord(reference: ExtractedReference): string {
  return reference.endLine ? `Lines ${reference.line}-${reference.endLine} exist` : `Line ${reference.line} exists`;
}

/** Judges one extracted citation. `files` resolves a cited path; `referenced` lists the answer's resolved files. */
export function judgeCitation(
  id: string,
  citation: ExtractedCitation,
  files: { get(path: string): CitationFile | undefined; referenced(): Array<CitationFile & { ok: true }> },
): CitationCheckItem {
  const reference = citation.reference;
  const base = {
    id,
    kind: citation.kind,
    ...(reference ? { path: reference.path, line: reference.line } : {}),
    ...(reference?.endLine ? { endLine: reference.endLine } : {}),
    ...(citation.kind === "quote" ? { quote: excerpt(citation.quote) } : {}),
  };
  if (!reference) {
    // An unattached quote: looked for in every file the answer references.
    const quote = (citation as { quote: string }).quote;
    for (const file of files.referenced()) {
      const starts = findQuote(file.lines, quote);
      if (starts.length > 0) {
        return { ...base, resolvedPath: file.resolvedPath, status: "verified", detail: `Found in ${file.resolvedPath} at line ${starts[0]}.`, actualLine: starts[0]! };
      }
    }
    return { ...base, status: "not-found", detail: "Not found in the files this answer references." };
  }
  const file = files.get(reference.path);
  if (!file || !file.ok) return { ...base, status: "not-found", detail: file && !file.ok ? file.detail : "No such file in this project." };
  const resolved = { ...base, resolvedPath: file.resolvedPath };
  const lastLine = reference.endLine ?? reference.line;
  if (citation.kind === "reference") {
    if (lastLine <= file.lines.length) {
      return { ...resolved, status: "verified", detail: `${lineWord(reference)} (the file has ${file.lines.length} lines).` };
    }
    return { ...resolved, status: "changed", detail: `The file has only ${file.lines.length} lines.` };
  }
  const starts = findQuote(file.lines, citation.quote);
  if (starts.length === 0) return { ...resolved, status: "changed", detail: "The file no longer contains the quoted code." };
  const nearest = starts.reduce((best, start) => (Math.abs(start - reference.line) < Math.abs(best - reference.line) ? start : best));
  if (Math.abs(nearest - reference.line) <= CITATION_CHECK_LINE_TOLERANCE) {
    return { ...resolved, status: "verified", detail: `The quoted code is at line ${nearest}.`, actualLine: nearest };
  }
  return { ...resolved, status: "changed", detail: `The quoted code is now at line ${nearest}.`, actualLine: nearest };
}

export function countCitationStatuses(items: readonly CitationCheckItem[]): CitationCheckResult["counts"] {
  const counts = { verified: 0, changed: 0, notFound: 0 };
  for (const item of items) {
    if (item.status === "verified") counts.verified += 1;
    else if (item.status === "changed") counts.changed += 1;
    else counts.notFound += 1;
  }
  return counts;
}

/** "3 verified · 1 changed · 1 not found" (zero counts left out). */
export function describeCitationCounts(counts: CitationCheckResult["counts"]): string {
  const parts = [
    counts.verified ? `${counts.verified} verified` : "",
    counts.changed ? `${counts.changed} changed` : "",
    counts.notFound ? `${counts.notFound} not found` : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "No references";
}
