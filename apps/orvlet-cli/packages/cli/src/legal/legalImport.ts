// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Public-domain authorities and user documents to pinpointed passages
// (specs/legal-matter-research.md, "Sources and passages").
import { basename, extname } from "node:path";
import { DomainError, sha256Text, shortId } from "../domain-workspace/store.js";
import { htmlToText } from "../domain-workspace/text.js";
import { child, descendants, elements, localName, parseXml, textOf, type XmlElement } from "../domain-workspace/xml.js";
import type { LegalSource, LegalSourceKind, Passage, PassageKind } from "./legalModel.js";

const LEVELS = new Set(["subsection", "paragraph", "subparagraph", "clause", "subclause", "item", "subitem"]);
const SKIP = new Set([...LEVELS, "notes", "note", "sourceCredit", "toc", "continuation", "chapeau"]);

export interface ImportOptions {
  kind?: LegalSourceKind;
  jurisdiction?: string;
  court?: string;
  date?: string;
  title?: string;
}

type Parsed = { source: Omit<LegalSource, "id" | "fileName" | "sha256" | "bytes" | "passageCount" | "importedAt">; passages: Omit<Passage, "id" | "sourceId">[] };

/** `/us/usc/t17/s107/a/1` -> `17 U.S.C. § 107(a)(1)`. */
export function uscPinpoint(identifier: string): string | null {
  const m = /^\/us\/usc\/t(\w+)\/s([\w.-]+)((?:\/[\w-]+)*)$/u.exec(identifier);
  if (!m) return null;
  return `${m[1]} U.S.C. § ${m[2]}${(m[3] ?? "").split("/").filter(Boolean).map((p) => `(${p})`).join("")}`;
}

function parseUslm(text: string): Parsed {
  const doc = parseXml(text);
  if (localName(doc.name) !== "uscDoc") throw new DomainError("invalid_input", "The XML is not a USLM <uscDoc>.");
  const meta = child(doc, "meta");
  const created = textOf(child(meta, "created")).slice(0, 10);
  const title = textOf(child(meta, "title")) || "United States Code";
  const passages: Parsed["passages"] = [];
  const push = (citation: string, body: string) => {
    const clean = body.replace(/\s+/gu, " ").trim();
    if (clean) passages.push({ kind: "statute", citation, text: clean, jurisdiction: "United States", court: "Statute", date: created });
  };
  const walk = (el: XmlElement, pin: string) => {
    for (const c of elements(el)) {
      const name = localName(c.name);
      if (name === "chapeau" || name === "continuation") push(pin, textOf(c));
      else if (name === "content") push(pin, textOf(c, SKIP));
      else if (LEVELS.has(name)) {
        const childPin = uscPinpoint(c.attrs.identifier ?? "") ?? pin;
        const own = [textOf(child(c, "num")), textOf(child(c, "heading")), textOf(child(c, "chapeau")), textOf(child(c, "content"), SKIP)].filter(Boolean).join(" ");
        push(childPin, own);
        walk({ ...c, children: elements(c).filter((x) => LEVELS.has(localName(x.name)) || localName(x.name) === "continuation") }, childPin);
      }
    }
  };
  for (const section of descendants(doc, "section")) {
    const pin = uscPinpoint(section.attrs.identifier ?? "");
    if (!pin || section.attrs.status === "repealed") continue;
    const heading = `${textOf(child(section, "num"))} ${textOf(child(section, "heading"))}`.trim();
    if (heading) push(pin, heading);
    walk(section, pin);
  }
  return {
    source: { kind: "uslm", title, citation: title, jurisdiction: "United States", court: "Statute", date: created,
      licence: "Public domain: works of the U.S. Government are not subject to copyright (17 U.S.C. § 105)." },
    passages,
  };
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");

function paragraphs(text: string): string[] {
  return text.split(/\n+/u).map((p) => p.replace(/\s+/gu, " ").trim()).filter((p) => p.length > 0);
}

function parseCap(root: Json): Parsed {
  const body = root.casebody as Json;
  const cites = Array.isArray(root.citations) ? (root.citations as Json[]) : [];
  const cite = str(cites.find((c) => c.type === "official")?.cite) || str(cites[0]?.cite) || str(root.name_abbreviation);
  const jurisdiction = str((root.jurisdiction as Json | undefined)?.name_long) || str((root.jurisdiction as Json | undefined)?.name);
  const court = str((root.court as Json | undefined)?.name);
  const date = str(root.decision_date);
  const passages: Parsed["passages"] = [];
  const add = (kind: PassageKind, citation: string, text: string) => passages.push({ kind, citation, text, jurisdiction, court, date });
  paragraphs(str(body.head_matter)).forEach((p, i) => add("headnote", `${cite}, head matter ¶${i + 1}`, p));
  for (const opinion of (Array.isArray(body.opinions) ? body.opinions : []) as Json[]) {
    const author = str(opinion.author).replace(/[,.]\s*$/u, "");
    const label = `${cite}, ${str(opinion.type) || "opinion"} opinion${author ? ` (${author})` : ""}`;
    paragraphs(str(opinion.text)).forEach((p, i) => add("case", `${label} ¶${i + 1}`, p));
  }
  return {
    source: { kind: "cap", title: str(root.name_abbreviation) || str(root.name), citation: cite, jurisdiction, court, date,
      licence: "Public domain case law from the Caselaw Access Project (Harvard Law School Library)." },
    passages,
  };
}

function parseCourtListener(root: Json, options: ImportOptions): Parsed {
  const text = str(root.plain_text) || htmlToText(str(root.html_with_citations) || str(root.html) || str(root.xml_harvard));
  const court = options.court ?? (str(root.court) || str(root.court_id));
  const date = options.date ?? (str(root.date_filed) || str(root.dateFiled));
  if (!court || !date) throw new DomainError("invalid_input", "This CourtListener file does not name its court and date; pass --court and --date.");
  const title = options.title ?? (str(root.case_name) || str(root.caseName) || `CourtListener opinion ${str(root.id) || root.id}`);
  const jurisdiction = options.jurisdiction ?? "United States";
  return {
    source: { kind: "courtlistener", title, citation: title, jurisdiction, court, date, licence: "Public domain court opinion saved from CourtListener (Free Law Project)." },
    passages: paragraphs(text).map((p, i) => ({ kind: "case" as const, citation: `${title} ¶${i + 1}`, text: p, jurisdiction, court, date })),
  };
}

function parseDocument(text: string, fileName: string, options: ImportOptions): Parsed {
  const plain = /\.html?$/iu.test(fileName) ? htmlToText(text) : text.replace(/\r\n/gu, "\n");
  const title = options.title ?? basename(fileName, extname(fileName));
  const paras = plain.split(/\n\s*\n|\n(?=\s*\d+\.\s)/u).map((p) => p.replace(/\s+/gu, " ").trim()).filter(Boolean);
  return {
    source: { kind: "document", title, citation: title, jurisdiction: options.jurisdiction ?? "", court: "", date: options.date ?? "", licence: "The user's own document.", text: plain },
    passages: paras.map((p, i) => ({ kind: "document" as const, citation: `${title} ¶${i + 1}`, text: p, jurisdiction: options.jurisdiction ?? "", court: "", date: options.date ?? "" })),
  };
}

export function parseLegalFile(bytes: Buffer, fileName: string, options: ImportOptions): { source: Omit<LegalSource, "id" | "importedAt">; passages: Passage[]; id: string } {
  const text = bytes.toString("utf8");
  const head = text.slice(0, 4096);
  const kind: LegalSourceKind = options.kind
    ?? (/<uscDoc\b/u.test(head) ? "uslm"
      : /^\s*\{/u.test(head) && /"casebody"/u.test(text) ? "cap"
      : /^\s*\{/u.test(head) && /"(plain_text|html_with_citations)"/u.test(text) ? "courtlistener"
      : "document");
  let parsed: Parsed;
  if (kind === "uslm") parsed = parseUslm(text);
  else if (kind === "cap" || kind === "courtlistener") {
    let root: Json;
    try {
      root = JSON.parse(text) as Json;
    } catch {
      throw new DomainError("invalid_input", `${fileName} is not valid JSON.`);
    }
    parsed = kind === "cap" ? parseCap(root) : parseCourtListener(root, options);
  } else parsed = parseDocument(text, fileName, options);
  if (options.jurisdiction && kind !== "document") parsed.source.jurisdiction = options.jurisdiction;
  if (parsed.passages.length === 0) throw new DomainError("invalid_input", `${fileName} has no passages.`);
  const sha256 = sha256Text(bytes);
  const id = shortId("s", sha256);
  return {
    id,
    source: { ...parsed.source, ...(options.title ? { title: options.title } : {}), fileName: basename(fileName), sha256, bytes: bytes.length, passageCount: parsed.passages.length },
    passages: parsed.passages.map((p, i) => ({ ...p, id: shortId("p", `${id}#${i}`), sourceId: id, ...(options.jurisdiction && kind !== "document" ? { jurisdiction: options.jurisdiction } : {}) })),
  };
}
