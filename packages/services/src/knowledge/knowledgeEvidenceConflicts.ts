// Conflicting evidence in one knowledge search (specs/knowledge-mac-sources.md, "Conflicting
// evidence"). Pure: ranked results in, groups of passages that describe the same subject from
// different sources with different dates or figures out. It flags; it never decides which source
// is right, and it never drops a passage.
import type { KnowledgeEvidenceConflict, KnowledgeSearchResult } from "@orvlet/shared";
import { basename } from "node:path";

const STOP = new Set(["the", "and", "for", "with", "from", "this", "that", "your", "our", "re", "fw", "fwd", "about", "notes", "note", "update", "meeting"]);

/** The subject a passage is about: its note/mail/event title or Markdown heading, else the file name. */
export function passageSubject(result: Pick<KnowledgeSearchResult, "path" | "heading" | "source">): string {
  const raw = result.source?.title ?? result.heading ?? basename(result.path).replace(/\.[^.]+$/u, "");
  return raw
    .replace(/^\s*((re|fwd?|aw|wg)\s*:\s*)+/iu, "")
    .replace(/[_-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function subjectTokens(subject: string): Set<string> {
  return new Set(
    subject
      .normalize("NFKC")
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((token) => token.length >= 3 && !STOP.has(token)),
  );
}

function sameSubject(left: Set<string>, right: Set<string>): boolean {
  if (left.size === 0 || right.size === 0) return false;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared) >= 0.5;
}

const FACT_PATTERNS: readonly RegExp[] = [
  /(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)/gu,
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b/giu,
  /\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/giu,
  /\b\d{1,2}:\d{2}\b/gu,
  /(?:[$€£]\s?)(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\b(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s?(?:usd|eur|gbp|dollars|euros)\b/giu,
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/giu,
  /\broom\s+[a-z0-9-]+\b/giu,
];

/** Dates, times, days, amounts and rooms stated in a passage, as written. */
export function passageFacts(text: string): string[] {
  const found: string[] = [];
  for (const pattern of FACT_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      const value = match[0].trim();
      if (!found.some((existing) => existing.toLowerCase() === value.toLowerCase())) found.push(value);
    }
  }
  // A plain time inside "9:30 am" is the same fact.
  return found.filter((fact) => !found.some((other) => other !== fact && other.length > fact.length && other.toLowerCase().includes(fact.toLowerCase()))).slice(0, 12);
}

function sourceLabel(result: KnowledgeSearchResult): string {
  switch (result.source?.kind) {
    case "notes":
      return "Notes";
    case "mail":
      return "Mail";
    case "calendar":
      return "Calendar";
    default:
      return basename(result.path);
  }
}

/**
 * Groups of at least two passages from different sources (items or files) about the same subject
 * whose stated facts (dates, times, days, amounts, rooms) differ. `newest` names the passage with
 * the most recent source date (the first one when none is dated).
 */
export function detectKnowledgeConflicts(results: readonly KnowledgeSearchResult[]): KnowledgeEvidenceConflict[] {
  const prepared = results.map((result, index) => ({
    result,
    position: index + 1,
    subject: passageSubject(result),
    tokens: subjectTokens(passageSubject(result)),
    facts: passageFacts(result.text),
    // "Newest" means the most recently written or received; an event's start date says when it happens.
    time: result.source?.date && result.source.dateKind !== "starts" ? Date.parse(result.source.date) : Number.NaN,
  }));
  const used = new Set<number>();
  const conflicts: KnowledgeEvidenceConflict[] = [];
  for (const anchor of prepared) {
    if (used.has(anchor.position)) continue;
    const group = prepared.filter(
      (other) => !used.has(other.position) && (other === anchor || (other.result.path !== anchor.result.path && sameSubject(anchor.tokens, other.tokens))),
    );
    // One passage per source item: several chunks of one note are one voice.
    const byPath = new Map<string, (typeof prepared)[number]>();
    for (const member of group) if (!byPath.has(member.result.path)) byPath.set(member.result.path, member);
    const members = [...byPath.values()];
    if (members.length < 2) continue;
    const dated = members.filter((member) => Number.isFinite(member.time));
    const factSets = members.map((member) => new Set(member.facts.map((fact) => fact.toLowerCase())));
    const differences: string[] = [];
    members.forEach((member, index) => {
      const unique = member.facts.filter((fact) => factSets.some((set, other) => other !== index && set.size > 0 && !set.has(fact.toLowerCase())));
      if (unique.length > 0) differences.push(`[${member.position}] (${sourceLabel(member.result)}) states ${unique.map((fact) => JSON.stringify(fact)).join(", ")}`);
    });
    // Same subject and same stated facts is agreement, whatever the dates.
    if (differences.length === 0) continue;
    for (const member of members) used.add(member.position);
    const newest = (dated.length > 0 ? dated.sort((left, right) => right.time - left.time)[0]! : members[0]!).position;
    conflicts.push({
      subject: anchor.subject,
      results: members.map((member) => member.position).sort((a, b) => a - b),
      newest,
      differences,
    });
  }
  return conflicts;
}
