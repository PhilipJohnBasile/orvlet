// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Citation verification against the stored filings (specs/filing-cited-research.md, "Verification
// is from the stored filing, not the model's word"). Pure over the inputs it is given.
import { foldForQuote, quoteOccurs } from "../domain-workspace/text.js";
import type { Fact, ModelRow } from "./filingsFacts.js";
import { findSection, sectionText } from "./filingsSections.js";
import type { CitationRef, DraftClaim, StoredFiling } from "./filingsStore.js";

export const MIN_QUOTE = 20;

export interface VerifyContext {
  filings: Map<string, { filing: StoredFiling; text: string } | { filing: StoredFiling; error: string }>;
  facts: Map<string, Fact>;
  modelRows: ModelRow[] | null;
}

function numbersIn(text: string): { raw: string; value: number; percent: boolean }[] {
  const out: { raw: string; value: number; percent: boolean }[] = [];
  for (const m of text.matchAll(/(\$?)(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(%|percent|billion|million|thousand)?/giu)) {
    const n = Number(m[2]!.replace(/,/gu, ""));
    const unit = (m[3] ?? "").toLowerCase();
    const decorated = !!m[1] || !!unit || m[2]!.includes(",") || m[2]!.includes(".");
    if (!decorated && (n < 100 || (n >= 1900 && n <= 2100))) continue; // item numbers, counts, years
    const scale = unit === "billion" ? 1e9 : unit === "million" ? 1e6 : unit === "thousand" ? 1e3 : 1;
    out.push({ raw: m[0].trim(), value: n * scale, percent: unit === "%" || unit === "percent" });
  }
  return out;
}

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(Math.abs(b) * 0.006, 1e-9);

function resolve(citation: CitationRef, ctx: VerifyContext): { ok: true; values: number[]; quote?: string } | { ok: false; reason: string } {
  if (citation.kind === "section") {
    const stored = ctx.filings.get(citation.accession);
    if (!stored) return { ok: false, reason: `filing ${citation.accession} is not in the store` };
    if ("error" in stored) return { ok: false, reason: stored.error };
    const section = findSection(stored.filing.sections, citation.item);
    if (!section) return { ok: false, reason: `${citation.accession} has no ${citation.item}` };
    if (foldForQuote(citation.quote).length < MIN_QUOTE) return { ok: false, reason: `the quote is shorter than ${MIN_QUOTE} characters` };
    if (!quoteOccurs(sectionText(stored.text, section), citation.quote, MIN_QUOTE)) {
      return { ok: false, reason: `the quote is not in ${citation.accession} ${section.id}` };
    }
    return { ok: true, values: [], quote: citation.quote };
  }
  if (citation.kind === "fact") {
    const fact = ctx.facts.get(citation.factId);
    return fact ? { ok: true, values: [fact.value] } : { ok: false, reason: `fact ${citation.factId} is not in the stored company facts` };
  }
  const row = ctx.modelRows?.find((r) => r.end === citation.end);
  const value = row?.values[citation.metric];
  if (!value || value.value === null) return { ok: false, reason: `the model has no ${citation.metric} for ${citation.end}` };
  return { ok: true, values: [value.value] };
}

/** Status `proposed` when every citation resolves and every figure is backed; otherwise `withheld`. */
export function verifyClaim(claim: Omit<DraftClaim, "status" | "reasons">, ctx: VerifyContext): DraftClaim {
  const reasons: string[] = [];
  if (claim.citations.length === 0) reasons.push("no citation");
  const values: number[] = [];
  const quotes: string[] = [];
  for (const citation of claim.citations) {
    const r = resolve(citation, ctx);
    if (!r.ok) reasons.push(r.reason);
    else {
      values.push(...r.values);
      if (r.quote) quotes.push(foldForQuote(r.quote).replace(/,/gu, ""));
    }
  }
  if (reasons.length === 0) {
    for (const n of numbersIn(claim.text)) {
      const inQuote = quotes.some((q) => q.includes(n.raw.replace(/[$,]/gu, "").replace(/\s*(%|percent|billion|million|thousand)$/iu, "").toLowerCase()));
      const inValues = values.some((v) => [v, v / 1e3, v / 1e6, v / 1e9].some((s) => close(n.value, s)) || (n.percent && close(n.value, v * 100)));
      if (!inQuote && !inValues) reasons.push(`the figure "${n.raw}" matches no cited quote, fact or metric`);
    }
  }
  return { ...claim, status: reasons.length ? "withheld" : "proposed", reasons };
}

export function parseCitation(raw: unknown): CitationRef | null {
  const c = raw as Record<string, unknown> | null;
  if (!c || typeof c !== "object") return null;
  if (c.kind === "section" && typeof c.accession === "string" && typeof c.item === "string" && typeof c.quote === "string") {
    return { kind: "section", accession: c.accession.trim(), item: c.item.trim(), quote: c.quote };
  }
  if (c.kind === "fact" && typeof c.factId === "string") return { kind: "fact", factId: c.factId.trim() };
  if (c.kind === "metric" && typeof c.metric === "string" && typeof c.end === "string") return { kind: "metric", metric: c.metric.trim(), end: c.end.trim() };
  return null;
}
