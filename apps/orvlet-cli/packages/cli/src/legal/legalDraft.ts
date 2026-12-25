// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Drafts over a matter's passages (specs/legal-matter-research.md, "Drafts"): one model request,
// every citation verified verbatim against the stored passage, human review, export and redline.
import type { DomainIo } from "../domain-workspace/command.js";
import { requestDomainJson } from "../domain-workspace/model-call.js";
import { DomainError, shortId } from "../domain-workspace/store.js";
import { foldForQuote, quoteOccurs, rankByBm25 } from "../domain-workspace/text.js";
import { passesFilters, type DraftEdit, type DraftFilters, type DraftParagraph, type LegalCitation, type LegalDraft, type Matter, type Passage } from "./legalModel.js";

export const REVIEW_NOTICE = "Draft prepared for attorney review. Not legal advice. Nothing was filed or sent.";
const MIN_QUOTE = 12;
const MAX_PASSAGES = 14;

const citationSchema = { type: "object", additionalProperties: false, required: ["passage", "quote"], properties: { passage: { type: "string" }, quote: { type: "string" } } };
const DRAFT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sections", "edits"],
  properties: {
    sections: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["heading", "paragraphs"],
        properties: {
          heading: { type: "string" },
          paragraphs: { type: "array", items: { type: "object", additionalProperties: false, required: ["text", "citations"], properties: { text: { type: "string" }, citations: { type: "array", items: citationSchema } } } },
        },
      },
    },
    edits: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["find", "replace", "rule", "citations"], properties: { find: { type: "string" }, replace: { type: "string" }, rule: { type: "string" }, citations: { type: "array", items: citationSchema } } },
    },
  },
} as const;

export function searchPassages(matter: Matter, query: string, filters: DraftFilters, limit: number): Passage[] {
  const pool = matter.passages.filter((p) => passesFilters(p, filters));
  return rankByBm25(query, pool.map((p) => `${p.citation} ${p.text}`), limit).map((i) => pool[i]!);
}

function checkCitations(citations: LegalCitation[], matter: Matter, filters: DraftFilters, allowDocument: string | null): string[] {
  const reasons: string[] = [];
  if (citations.length === 0) reasons.push("no citation");
  for (const c of citations) {
    const p = matter.passages.find((x) => x.id === c.passage);
    if (!p) reasons.push(`passage ${c.passage} is not in this matter`);
    else if (p.kind === "headnote") reasons.push(`${p.citation} is head matter, not the court's text`);
    else if (p.kind === "document" ? p.sourceId !== allowDocument : !passesFilters(p, filters)) reasons.push(`${p.citation} is outside this draft's filters`);
    else if (foldForQuote(c.quote).length < MIN_QUOTE) reasons.push(`the quote from ${p.citation} is shorter than ${MIN_QUOTE} characters`);
    else if (!quoteOccurs(p.text, c.quote, MIN_QUOTE)) reasons.push(`the quote is not in ${p.citation}`);
  }
  return reasons;
}

const asCitations = (v: unknown): LegalCitation[] =>
  (Array.isArray(v) ? v : []).map((c) => ({ passage: String((c as LegalCitation)?.passage ?? "").trim(), quote: String((c as LegalCitation)?.quote ?? "") }));

export async function createDraft(input: { io: DomainIo; matter: Matter; question: string; model: string; document?: string; filters: DraftFilters }): Promise<LegalDraft & { requestsSent: number }> {
  const { matter } = input;
  const doc = input.document ? matter.sources.find((s) => s.id === input.document && s.kind === "document") : undefined;
  if (input.document && !doc) throw new DomainError("not_found", `${input.document} is not a document in this matter.`);
  const authorities = searchPassages({ ...matter, passages: matter.passages.filter((p) => p.kind !== "document" && p.kind !== "headnote") }, input.question, input.filters, MAX_PASSAGES);
  if (authorities.length === 0) throw new DomainError("not_found", "No authority in this matter passes the filters and matches the question.");
  const docPassages = doc ? matter.passages.filter((p) => p.sourceId === doc.id) : [];
  const rules = matter.playbook?.rules ?? [];
  const show = (p: Passage) => `[${p.id}] ${p.citation} (${p.court || "user document"}${p.date ? `, ${p.date}` : ""}):\n${p.text}`;
  const reply = await requestDomainJson({
    ctx: input.io.ctx, deps: input.io.deps, workingDirectory: input.io.cwd, model: input.model, querySource: "legal_draft", maxOutputTokens: 3500,
    system:
      "You prepare a legal research memo draft for a lawyer to review. Use only the passages given. Every paragraph must cite at least one passage as " +
      '{"passage":"<passage id in brackets, like p-0123456789ab>","quote":"<words copied exactly from that passage, 12 to 200 characters>"}. ' +
      "Never paraphrase inside a quote. " +
      (doc ? 'Also propose edits to the user\'s document under the playbook rules: {"find":"<exact text from the document>","replace":"<new text>","rule":"<rule id>","citations":[...]}. ' : 'Return "edits": []. ') +
      'Reply with JSON only: {"sections":[{"heading":...,"paragraphs":[{"text":...,"citations":[...]}]}],"edits":[...]}. Use 2 to 4 sections.',
    user: [
      `Question: ${input.question}`,
      `Authorities:\n${authorities.map(show).join("\n\n")}`,
      ...(rules.length ? [`Playbook rules:\n${rules.map((r) => `- ${r.id}: ${r.title}. ${r.instruction}`).join("\n")}`] : []),
      ...(doc ? [`The user's document "${doc.title}":\n${docPassages.map(show).join("\n\n")}`] : []),
    ].join("\n\n"),
    jsonSchema: DRAFT_SCHEMA as unknown as Record<string, unknown>,
  });
  const parsed = reply.parsed as { sections?: unknown; edits?: unknown } | null;
  if (!parsed || !Array.isArray(parsed.sections)) throw new DomainError("invalid_input", `The model did not return a draft: ${reply.parseError ?? reply.text.slice(0, 200)}`);
  const sections = (parsed.sections as Record<string, unknown>[]).map((s) => ({
    heading: String(s.heading ?? "Untitled"),
    review: "unreviewed" as const,
    paragraphs: (Array.isArray(s.paragraphs) ? (s.paragraphs as Record<string, unknown>[]) : []).map((p): DraftParagraph => {
      const citations = asCitations(p.citations);
      const reasons = checkCitations(citations, matter, input.filters, doc?.id ?? null);
      return { text: String(p.text ?? ""), citations, kept: reasons.length === 0, reasons };
    }),
  }));
  const edits = (Array.isArray(parsed.edits) ? (parsed.edits as Record<string, unknown>[]) : []).map((e, n): DraftEdit => {
    const citations = asCitations(e.citations);
    const reasons = checkCitations(citations, matter, input.filters, doc?.id ?? null);
    const find = String(e.find ?? "");
    if (!doc) reasons.push("the draft has no document");
    else if (!find.trim() || !(doc.text ?? "").includes(find)) reasons.push("the text to replace is not in the document");
    if (!rules.some((r) => r.id === e.rule)) reasons.push(`no playbook rule ${String(e.rule)}`);
    return { id: `e${n + 1}`, find, replace: String(e.replace ?? ""), rule: String(e.rule ?? ""), citations, status: reasons.length ? "withheld" : "proposed", reasons };
  });
  const createdAt = new Date().toISOString();
  const draft: LegalDraft = {
    id: shortId("d", `${matter.id}#${input.question}#${createdAt}`), question: input.question, model: input.model, document: doc?.id ?? null,
    filters: input.filters, createdAt, passages: authorities.map((p) => p.id), sections, edits,
  };
  matter.drafts.push(draft);
  return { ...draft, requestsSent: reply.requestsSent };
}

export function findDraft(matter: Matter, id: string): LegalDraft {
  const d = matter.drafts.find((x) => x.id === id);
  if (!d) throw new DomainError("not_found", `Matter ${matter.name} has no draft ${id}.`);
  return d;
}

function citeLine(matter: Matter, c: LegalCitation): string {
  const p = matter.passages.find((x) => x.id === c.passage);
  return `${p?.citation ?? c.passage}: “${c.quote.trim()}”`;
}

export function exportMemo(matter: Matter, draft: LegalDraft): string {
  const pending = draft.sections.filter((s) => s.review === "unreviewed" && s.paragraphs.some((p) => p.kept));
  if (pending.length) {
    throw new DomainError("refused", `Review every section before export; unreviewed: ${pending.map((s) => `"${s.heading}"`).join(", ")}.`);
  }
  const lines = [`# ${draft.question}`, "", `_${REVIEW_NOTICE}_`, "", `Matter: ${matter.name}. Prepared ${draft.createdAt} with ${draft.model}.`, ""];
  let n = 0;
  const notes: string[] = [];
  for (const s of draft.sections.filter((x) => x.review === "approved")) {
    lines.push(`## ${s.heading}`, "");
    for (const p of s.paragraphs.filter((x) => x.kept)) {
      const marks = p.citations.map((c) => {
        n += 1;
        notes.push(`[${n}] ${citeLine(matter, c)}`);
        return `[${n}]`;
      });
      lines.push(`${p.text} ${marks.join("")}`, "");
    }
  }
  const withheld = draft.sections.flatMap((s) => s.paragraphs.filter((p) => !p.kept).map((p) => `- (${s.heading}) ${p.text} — withheld: ${p.reasons.join("; ")}`));
  lines.push("## Citations", "", ...notes, "");
  if (withheld.length) lines.push("## Withheld (citation did not verify)", "", ...withheld, "");
  return lines.join("\n");
}

/** The document with playbook replacements and approved edits marked; the original file is untouched. */
export function redline(matter: Matter, draft: LegalDraft): string {
  const doc = matter.sources.find((s) => s.id === draft.document);
  if (!doc?.text) throw new DomainError("not_found", "This draft has no document to redline.");
  const text = doc.text;
  type Change = { start: number; end: number; insert: string; note: string };
  const changes: Change[] = [];
  const free = (start: number, end: number) => changes.every((c) => end <= c.start || start >= c.end);
  for (const rule of matter.playbook?.rules ?? []) {
    if (!rule.find || rule.replaceWith === undefined) continue;
    for (let at = text.indexOf(rule.find); at >= 0; at = text.indexOf(rule.find, at + rule.find.length)) {
      if (free(at, at + rule.find.length)) changes.push({ start: at, end: at + rule.find.length, insert: rule.replaceWith, note: `playbook ${rule.id}` });
    }
  }
  const skipped: string[] = [];
  for (const edit of draft.edits.filter((e) => e.status === "approved")) {
    const at = text.indexOf(edit.find);
    if (at >= 0 && free(at, at + edit.find.length)) {
      changes.push({ start: at, end: at + edit.find.length, insert: edit.replace, note: `${edit.id}, rule ${edit.rule}; ${edit.citations.map((c) => citeLine(matter, c)).join("; ")}` });
    } else skipped.push(`${edit.id} overlaps another change or no longer matches`);
  }
  changes.sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = 0;
  const notes: string[] = [];
  changes.forEach((c, i) => {
    out += `${text.slice(cursor, c.start)}~~${text.slice(c.start, c.end)}~~ **${c.insert}** [R${i + 1}]`;
    notes.push(`[R${i + 1}] ${c.note}`);
    cursor = c.end;
  });
  out += text.slice(cursor);
  return [`# Redline: ${doc.title}`, "", `_${REVIEW_NOTICE}_`, "", out, "", "## Changes", "", ...notes, ...(skipped.length ? ["", ...skipped] : []), ""].join("\n");
}
