// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Explicit, attributable SEC EDGAR requests (specs/filing-cited-research.md, "Fetching"): the
// user's declared User-Agent, one request at a time, each starting at least 120 ms after the previous response ended, every URL reported, no
// retry. Work offline refuses the connection through the process guard.
import { isLoopbackHost } from "@orvlet/shared/offline-mode";
import { DomainError } from "../domain-workspace/store.js";
import { filingText, splitSections } from "./filingsSections.js";
import { flattenFacts } from "./filingsFacts.js";
import { padCik, type FilingsStore, type StoredFiling } from "./filingsStore.js";

const MIN_SPACING_MS = 120;
const EMAIL = /[^\s@<>()]+@[^\s@<>()]+\.[A-Za-z]{2,}/u;

export function declaredUserAgent(flag: string | undefined, env: NodeJS.ProcessEnv): string {
  const value = (flag ?? env.ORVLET_SEC_USER_AGENT ?? "").trim();
  if (!value || !EMAIL.test(value)) {
    throw new DomainError(
      "refused",
      'SEC EDGAR asks every automated request to name the requester with a contact e-mail. Pass --user-agent "Your Name you@example.org" (or set ORVLET_SEC_USER_AGENT); Orvlet never invents one. Nothing was requested.',
    );
  }
  return value;
}

function baseUrl(value: string | undefined, fallback: string): string {
  const raw = (value?.trim() || fallback).replace(/\/+$/u, "");
  const url = new URL(raw);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new DomainError("invalid_input", `${raw} must be https (or http on this Mac for a test mirror).`);
  }
  return raw;
}

export interface FetchReport {
  requests: { url: string; status: number; bytes: number }[];
  cik: string;
  name: string;
  filings: string[];
  factsStored: boolean;
}

export async function fetchFromEdgar(input: {
  store: FilingsStore;
  company: string;
  userAgent: string;
  forms: string[];
  limit: number;
  /** Specific filings to fetch instead of the most recent of `forms`. */
  accessions: string[];
  documents: boolean;
  env: NodeJS.ProcessEnv;
  onRequest: (url: string) => void;
}): Promise<FetchReport> {
  const data = baseUrl(input.env.ORVLET_SEC_DATA_BASE_URL, "https://data.sec.gov");
  const www = baseUrl(input.env.ORVLET_SEC_WWW_BASE_URL, "https://www.sec.gov");
  const report: FetchReport = { requests: [], cik: "", name: "", filings: [], factsStored: false };
  let last = 0;
  const get = async (url: string): Promise<Uint8Array> => {
    const wait = last + MIN_SPACING_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    input.onRequest(url);
    let response: Response;
    try {
      response = await fetch(url, { headers: { "User-Agent": input.userAgent, Accept: "application/json, text/html;q=0.9, */*;q=0.5" } });
    } catch (error) {
      const cause = error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : String(error);
      throw new DomainError("refused", `The request to ${url} failed: ${cause}. Nothing is retried.`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    // Spacing counts from the end of the previous response, so a slow connection setup on one
    // request cannot bring the next one closer than the minimum at the server.
    last = Date.now();
    report.requests.push({ url, status: response.status, bytes: bytes.length });
    if (!response.ok) throw new DomainError("refused", `${url} answered HTTP ${response.status}. Nothing is retried.`);
    return bytes;
  };
  const json = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString("utf8")) as Record<string, unknown>;

  let cik: string;
  if (/^\d{1,10}$/u.test(input.company.replace(/^CIK/iu, ""))) cik = padCik(input.company);
  else {
    const tickers = json(await get(`${www}/files/company_tickers.json`)) as Record<string, { cik_str: number; ticker: string }>;
    const match = Object.values(tickers).find((t) => t.ticker.toUpperCase() === input.company.toUpperCase());
    if (!match) throw new DomainError("not_found", `SEC's ticker map has no ${input.company}.`);
    cik = padCik(match.cik_str);
  }
  const submissions = json(await get(`${data}/submissions/CIK${cik}.json`));
  report.cik = cik;
  report.name = String(submissions.name ?? "");
  const factsBytes = await get(`${data}/api/xbrl/companyfacts/CIK${cik}.json`);
  flattenFacts(json(factsBytes));
  const factsSha256 = await input.store.writeFacts(cik, factsBytes);
  report.factsStored = true;
  input.store.upsertCompany({
    cik, name: report.name, tickers: Array.isArray(submissions.tickers) ? (submissions.tickers as string[]).map((t) => t.toUpperCase()) : [],
    factsSha256, factsOrigin: "edgar",
  });
  if (input.documents) {
    const recent = ((submissions.filings as Record<string, unknown> | undefined)?.recent ?? {}) as Record<string, string[]>;
    const picks: number[] = [];
    if (input.accessions.length) {
      for (const accession of input.accessions) {
        const i = (recent.accessionNumber ?? []).indexOf(accession);
        if (i < 0) throw new DomainError("not_found", `${accession} is not among the recent filings of CIK ${cik}.`);
        picks.push(i);
      }
    } else {
      (recent.form ?? []).forEach((form, i) => {
        if (input.forms.includes(form) && picks.length < input.limit) picks.push(i);
      });
    }
    for (const i of picks) {
      const accession = recent.accessionNumber![i]!;
      const document = recent.primaryDocument![i]!;
      const url = `${www}/Archives/edgar/data/${Number(cik)}/${accession.replace(/-/gu, "")}/${document}`;
      const bytes = await get(url);
      const filing: StoredFiling = {
        accession, cik, form: recent.form![i]!, filed: recent.filingDate![i]!, reportDate: recent.reportDate?.[i] || null, document,
        origin: "edgar", url, sha256: "", bytes: bytes.length, sections: [], storedAt: new Date().toISOString(),
      };
      filing.sha256 = await input.store.writeDocument(filing, bytes);
      filing.sections = splitSections(filingText(Buffer.from(bytes).toString("utf8"), document), filing.form);
      input.store.upsertFiling(filing);
      report.filings.push(accession);
    }
  }
  await input.store.save();
  return report;
}
