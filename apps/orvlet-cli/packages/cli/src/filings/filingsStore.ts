// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The filings store (specs/filing-cited-research.md): index, stored filing documents and company
// facts, each with its SHA-256. The index is the single owner of companies, models and drafts.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DomainError, cliStoreRoot, readJsonFile, sha256Text, writeJsonFile, writePrivateFile } from "../domain-workspace/store.js";
import type { FinancialModelDefinition, ModelRow } from "./filingsFacts.js";
import type { FilingSection } from "./filingsSections.js";

export interface StoredCompany {
  cik: string;
  name: string;
  tickers: string[];
  factsSha256: string | null;
  factsOrigin: "edgar" | "user" | null;
  updatedAt: string;
}

export interface StoredFiling {
  accession: string;
  cik: string;
  form: string;
  filed: string;
  reportDate: string | null;
  document: string;
  origin: "edgar" | "user";
  url: string | null;
  sha256: string;
  bytes: number;
  sections: FilingSection[];
  storedAt: string;
}

export type CitationRef =
  | { kind: "section"; accession: string; item: string; quote: string }
  | { kind: "fact"; factId: string }
  | { kind: "metric"; metric: string; end: string };

export interface DraftClaim {
  id: string;
  text: string;
  citations: CitationRef[];
  status: "proposed" | "accepted" | "rejected" | "withheld";
  reasons: string[];
}

export interface ResearchDraft {
  id: string;
  cik: string;
  question: string;
  model: string;
  financialModel: string | null;
  /** The model values the draft was given, each with its fact ids. */
  modelRows: ModelRow[] | null;
  createdAt: string;
  passages: { accession: string; item: string; sha256: string }[];
  claims: DraftClaim[];
}

export interface FilingsIndex {
  format: "orvlet.filings";
  version: 1;
  companies: StoredCompany[];
  filings: StoredFiling[];
  models: { name: string; definition: FinancialModelDefinition; savedAt: string }[];
  drafts: ResearchDraft[];
}

const emptyIndex = (): FilingsIndex => ({ format: "orvlet.filings", version: 1, companies: [], filings: [], models: [], drafts: [] });

export const padCik = (cik: string | number): string => {
  const digits = String(cik).replace(/^CIK/iu, "").replace(/\D/gu, "");
  if (!digits || digits.length > 10) throw new DomainError("invalid_input", `${cik} is not a CIK.`);
  return digits.padStart(10, "0");
};

export class FilingsStore {
  private constructor(
    readonly root: string,
    readonly index: FilingsIndex,
  ) {}

  static async open(env: NodeJS.ProcessEnv): Promise<FilingsStore> {
    const root = join(cliStoreRoot(env), "filings");
    return new FilingsStore(root, await readJsonFile(join(root, "index.json"), emptyIndex));
  }

  async save(): Promise<void> {
    await writeJsonFile(join(this.root, "index.json"), this.index);
  }

  documentPath(filing: Pick<StoredFiling, "accession" | "document">): string {
    const ext = /\.(txt)$/iu.test(filing.document) ? "txt" : "htm";
    return join(this.root, "documents", `${filing.accession}.${ext}`);
  }

  factsPath(cik: string): string {
    return join(this.root, "facts", `CIK${padCik(cik)}.json`);
  }

  async writeDocument(filing: Pick<StoredFiling, "accession" | "document">, bytes: Uint8Array): Promise<string> {
    await writePrivateFile(this.documentPath(filing), bytes);
    return sha256Text(bytes);
  }

  async writeFacts(cik: string, bytes: Uint8Array): Promise<string> {
    await writePrivateFile(this.factsPath(cik), bytes);
    return sha256Text(bytes);
  }

  /** The stored document text, refusing a copy whose hash no longer matches the index. */
  async documentText(filing: StoredFiling): Promise<string> {
    const bytes = await readFile(this.documentPath(filing)).catch(() => {
      throw new DomainError("not_found", `The stored copy of ${filing.accession} is missing.`);
    });
    if (sha256Text(bytes) !== filing.sha256) {
      throw new DomainError("conflict", `The stored copy of ${filing.accession} changed since it was stored; its citations cannot be verified.`);
    }
    return bytes.toString("utf8");
  }

  async facts(cik: string): Promise<unknown | null> {
    const company = this.company(cik);
    if (!company?.factsSha256) return null;
    const bytes = await readFile(this.factsPath(cik)).catch(() => null);
    if (!bytes) return null;
    if (sha256Text(bytes) !== company.factsSha256) {
      throw new DomainError("conflict", `The stored company facts of CIK ${padCik(cik)} changed since they were stored.`);
    }
    return JSON.parse(bytes.toString("utf8")) as unknown;
  }

  company(cikOrTicker: string): StoredCompany | undefined {
    const t = cikOrTicker.trim().toUpperCase();
    return this.index.companies.find((c) => c.tickers.includes(t) || (/^\d+$/u.test(t) && c.cik === padCik(t)));
  }

  upsertCompany(company: Omit<StoredCompany, "updatedAt">): StoredCompany {
    const existing = this.index.companies.find((c) => c.cik === company.cik);
    const merged: StoredCompany = existing
      ? { ...existing, ...company, tickers: [...new Set([...existing.tickers, ...company.tickers])], updatedAt: new Date().toISOString() }
      : { ...company, updatedAt: new Date().toISOString() };
    this.index.companies = [...this.index.companies.filter((c) => c.cik !== company.cik), merged];
    return merged;
  }

  upsertFiling(filing: StoredFiling): void {
    this.index.filings = [...this.index.filings.filter((f) => f.accession !== filing.accession), filing];
  }

  requireCompany(cikOrTicker: string): StoredCompany {
    const company = this.company(cikOrTicker);
    if (!company) throw new DomainError("not_found", `No stored company matches ${cikOrTicker}; fetch or import it first.`);
    return company;
  }
}
