// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Matter store (specs/legal-matter-research.md): one private directory per matter; the matter file
// is the single owner of its sources, passages, playbook and drafts.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DomainError, cliStoreRoot, readJsonFile, shortId, writeJsonFile } from "../domain-workspace/store.js";

export type LegalSourceKind = "uslm" | "cap" | "courtlistener" | "document";
export type PassageKind = "statute" | "case" | "headnote" | "document";

export interface LegalSource {
  id: string;
  kind: LegalSourceKind;
  title: string;
  citation: string;
  jurisdiction: string;
  court: string;
  date: string;
  licence: string;
  fileName: string;
  sha256: string;
  bytes: number;
  passageCount: number;
  importedAt: string;
  /** Full text of a user document, kept for its redline. */
  text?: string;
}

export interface Passage {
  id: string;
  sourceId: string;
  kind: PassageKind;
  citation: string;
  text: string;
  jurisdiction: string;
  court: string;
  date: string;
}

export interface PlaybookRule {
  id: string;
  title: string;
  instruction: string;
  find?: string;
  replaceWith?: string;
}

export interface LegalCitation {
  passage: string;
  quote: string;
}
export interface DraftParagraph {
  text: string;
  citations: LegalCitation[];
  kept: boolean;
  reasons: string[];
}
export interface DraftSection {
  heading: string;
  paragraphs: DraftParagraph[];
  review: "unreviewed" | "approved" | "rejected";
}
export interface DraftEdit {
  id: string;
  find: string;
  replace: string;
  rule: string;
  citations: LegalCitation[];
  status: "proposed" | "approved" | "rejected" | "withheld";
  reasons: string[];
}
export interface DraftFilters {
  jurisdiction?: string;
  court?: string;
  from?: string;
  to?: string;
  kind?: PassageKind;
}
export interface LegalDraft {
  id: string;
  question: string;
  model: string;
  document: string | null;
  filters: DraftFilters;
  createdAt: string;
  passages: string[];
  sections: DraftSection[];
  edits: DraftEdit[];
}

export interface Matter {
  format: "orvlet.legal-matter";
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  sources: LegalSource[];
  passages: Passage[];
  playbook: { rules: PlaybookRule[] } | null;
  drafts: LegalDraft[];
}

export function mattersRoot(env: NodeJS.ProcessEnv): string {
  return join(cliStoreRoot(env), "legal", "matters");
}

export class MatterStore {
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  private file(id: string): string {
    return join(mattersRoot(this.env), id, "matter.json");
  }

  async list(): Promise<Matter[]> {
    const names = await readdir(mattersRoot(this.env)).catch(() => [] as string[]);
    const out: Matter[] = [];
    for (const name of names.sort()) {
      const m = await readJsonFile<Matter | null>(this.file(name), () => null);
      if (m) out.push(m);
    }
    return out;
  }

  async create(name: string): Promise<Matter> {
    if (!name.trim()) throw new DomainError("invalid_input", "A matter needs a name.");
    const all = await this.list();
    if (all.some((m) => m.name === name)) throw new DomainError("conflict", `A matter named ${name} exists.`);
    const createdAt = new Date().toISOString();
    const matter: Matter = { format: "orvlet.legal-matter", version: 1, id: shortId("m", `${name}#${createdAt}`), name, createdAt, sources: [], passages: [], playbook: null, drafts: [] };
    await this.save(matter);
    return matter;
  }

  /** A matter by id or name; another matter's data is never read. */
  async open(idOrName: string): Promise<Matter> {
    const byId = /^m-[0-9a-f]{12}$/u.test(idOrName) ? await readJsonFile<Matter | null>(this.file(idOrName), () => null) : null;
    const matter = byId ?? (await this.list()).find((m) => m.name === idOrName);
    if (!matter) throw new DomainError("not_found", `There is no matter ${idOrName}.`);
    return matter;
  }

  async save(matter: Matter): Promise<void> {
    await writeJsonFile(this.file(matter.id), matter);
  }

  async remove(matter: Matter): Promise<void> {
    await rm(join(mattersRoot(this.env), matter.id), { recursive: true, force: true });
  }
}

/** Jurisdiction applies to every passage; court and date apply to court opinions only. */
export function passesFilters(p: Passage, f: DraftFilters): boolean {
  const has = (value: string, wanted?: string) => !wanted || value.toLowerCase().includes(wanted.toLowerCase());
  const opinion = p.kind === "case" || p.kind === "headnote";
  return (
    has(p.jurisdiction, f.jurisdiction) &&
    (!f.kind || p.kind === f.kind) &&
    (!opinion || has(p.court, f.court)) &&
    (!opinion || !f.from || (p.date !== "" && p.date >= f.from)) &&
    (!opinion || !f.to || (p.date !== "" && p.date.slice(0, f.to.length) <= f.to))
  );
}
