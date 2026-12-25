// Importing and exporting project memory as text (row 1878, specs/memory-import-export.md). Pure:
// the prompt the user copies to another assistant, the parser that turns its answer into proposed
// memory entries the user reviews one by one, and the text export of the project's own memory.
// Nothing is saved here; the Local Host's memory store saves what the user accepts.
import { findPersonalIdentifier, classifySensitive, type SensitiveCategory } from "./memory-sensitive.js";

export const MEMORY_IMPORT_MAX_TEXT_CHARS = 200_000;
export const MEMORY_IMPORT_MAX_PROPOSALS = 100;
export const MEMORY_IMPORT_MAX_ENTRY_CHARS = 1_000;
export const MEMORY_IMPORT_DESCRIPTION_CHARS = 120;

/** The prompt the user pastes into another assistant to get an export Orvlet can read. */
export const MEMORY_IMPORT_PROMPT = [
  "I am moving to another assistant and want to bring over what you remember about me.",
  "List everything you have saved or learned about me and my work as short, self-contained statements, one per line, each starting with \"- \".",
  "Group them under these headings, leaving a heading out when it has nothing: \"## About me\", \"## Preferences and instructions\", \"## Projects\", \"## Tools and references\".",
  "Write each statement so it makes sense on its own, in the third person (for example \"Prefers short answers\" or \"Works on a Rust CLI called foo\"), and add the date when you know it.",
  "Do not include passwords, keys, tokens, government ID numbers, bank or card numbers, or anything you were told in confidence.",
  "Output only the list, without commentary.",
].join("\n");

export type ProposedMemoryType = "user" | "feedback" | "project" | "reference";

export interface MemoryImportProposal {
  /** Position in the pasted text, stable for one parse. */
  id: number;
  /** The one-line summary (the memory's description). */
  description: string;
  content: string;
  type: ProposedMemoryType;
  /** The heading the line was under, when there was one. */
  heading?: string;
  /** Why saving it would be skipped or needs attention; empty when nothing is expected. */
  flags: MemoryImportFlag[];
}

export type MemoryImportFlag =
  | { kind: "identifier"; label: string }
  | { kind: "sensitive"; categories: SensitiveCategory[] }
  | { kind: "secret" };

const SECRETISH =
  /\b(?:pass(?:word|phrase)?|passwd|secret|token|api[_-]?key|private[_-]?key)\s*[:=]\s*\S{6,}|\b(?:sk|ghp|gho|xox[bap])-?[A-Za-z0-9_-]{16,}\b|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/iu;

function typeForHeading(heading: string | undefined, text: string): ProposedMemoryType {
  const h = (heading ?? "").toLowerCase();
  if (/(preference|instruction|style|rule|how (?:i|to))/u.test(h)) return "feedback";
  if (/(project|work|goal|company|team)/u.test(h)) return "project";
  if (/(tool|reference|resource|link|stack)/u.test(h)) return "reference";
  if (/(about|personal|background|profile|me)\b/u.test(h)) return "user";
  if (/^(?:prefers?|likes?|wants?|always|never|asks?)\b/iu.test(text)) return "feedback";
  return "user";
}

function summarize(text: string): string {
  const oneLine = text.replace(/\s+/gu, " ").trim();
  if (oneLine.length <= MEMORY_IMPORT_DESCRIPTION_CHARS) return oneLine;
  return `${oneLine.slice(0, MEMORY_IMPORT_DESCRIPTION_CHARS - 1).trimEnd()}…`;
}

function flagsFor(text: string): MemoryImportFlag[] {
  const flags: MemoryImportFlag[] = [];
  const identifier = findPersonalIdentifier(text);
  if (identifier) flags.push({ kind: "identifier", label: identifier });
  if (SECRETISH.test(text)) flags.push({ kind: "secret" });
  const categories = classifySensitive(text);
  if (categories.length > 0) flags.push({ kind: "sensitive", categories });
  return flags;
}

/**
 * Turns another assistant's memory export into proposed entries. A bullet (`-`, `*`, `•`, `1.`)
 * is one entry; a paragraph without bullets is one entry; Markdown headings give each entry its
 * heading and a type guess; fenced code, empty lines and duplicates are dropped. Over-long entries
 * are cut at the entry limit, and the list stops at the proposal limit (`truncated`).
 */
export function parseMemoryImport(text: string): { proposals: MemoryImportProposal[]; truncated: boolean } {
  const lines = text.slice(0, MEMORY_IMPORT_MAX_TEXT_CHARS).replace(/\r\n?/gu, "\n").split("\n");
  const proposals: MemoryImportProposal[] = [];
  const seen = new Set<string>();
  let heading: string | undefined;
  let paragraph: string[] = [];
  let inFence = false;
  let truncated = false;
  const push = (raw: string): void => {
    const content = raw.replace(/\s+/gu, " ").replace(/^["“]|["”]$/gu, "").trim();
    if (content.length < 3) return;
    const key = content.toLowerCase();
    if (seen.has(key)) return;
    if (proposals.length >= MEMORY_IMPORT_MAX_PROPOSALS) {
      truncated = true;
      return;
    }
    seen.add(key);
    const bounded = content.length > MEMORY_IMPORT_MAX_ENTRY_CHARS ? content.slice(0, MEMORY_IMPORT_MAX_ENTRY_CHARS) : content;
    proposals.push({
      id: proposals.length,
      description: summarize(bounded),
      content: bounded,
      type: typeForHeading(heading, bounded),
      ...(heading ? { heading } : {}),
      flags: flagsFor(bounded),
    });
  };
  const flushParagraph = (): void => {
    if (paragraph.length > 0) push(paragraph.join(" "));
    paragraph = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      flushParagraph();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line === "") {
      flushParagraph();
      continue;
    }
    const headingMatch = /^#{1,6}\s+(.+?)\s*#*$/u.exec(line);
    if (headingMatch) {
      flushParagraph();
      heading = headingMatch[1]!.replace(/[*_`]/gu, "").trim();
      continue;
    }
    const bullet = /^(?:[-*•]|\d{1,3}[.)])\s+(.+)$/u.exec(line);
    if (bullet) {
      flushParagraph();
      push(bullet[1]!);
      continue;
    }
    paragraph.push(line);
  }
  flushParagraph();
  return { proposals, truncated };
}

export interface MemoryExportEntry {
  name: string;
  description: string;
  body: string;
  type?: string;
  layer: string;
  updatedAt: number;
}

/** The project's own memory as Markdown text, newest first, for copying elsewhere. */
export function formatMemoryExport(entries: readonly MemoryExportEntry[], options: { projectLabel?: string; now?: Date } = {}): string {
  const header = [
    `# Memory export${options.projectLabel ? `: ${options.projectLabel}` : ""}`,
    `Exported ${(options.now ?? new Date()).toISOString().slice(0, 10)} from Orvlet. ${entries.length} ${entries.length === 1 ? "memory" : "memories"}.`,
    "",
  ];
  const sorted = [...entries].sort((left, right) => right.updatedAt - left.updatedAt || left.name.localeCompare(right.name, "en"));
  const body = sorted.flatMap((entry) => [
    `## ${entry.description}`,
    `- type: ${entry.type ?? "unspecified"}; layer: ${entry.layer}; updated: ${new Date(entry.updatedAt).toISOString().slice(0, 10)}`,
    "",
    entry.body.trim(),
    "",
  ]);
  return [...header, ...body].join("\n").replace(/\n{3,}/gu, "\n\n").trimEnd() + "\n";
}
