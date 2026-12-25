// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Research drafts over stored filings (specs/filing-cited-research.md, "Research drafts"): passage
// selection, one model request, verification of every claim, human review and the cited report.
import type { DomainIo } from "../domain-workspace/command.js";
import { requestDomainJson } from "../domain-workspace/model-call.js";
import { DomainError, shortId } from "../domain-workspace/store.js";
import { rankByBm25 } from "../domain-workspace/text.js";
import { flattenFacts, runModel, type Fact, type ModelRow } from "./filingsFacts.js";
import { filingText, passages, sectionText } from "./filingsSections.js";
import type { DraftClaim, FilingsStore, ResearchDraft, StoredFiling } from "./filingsStore.js";
import { parseCitation, verifyClaim, type VerifyContext } from "./filingsVerify.js";

export const NOT_ADVICE = "Research notes from public SEC filings; not investment advice.";
const MAX_PASSAGES = 12;

const CLAIMS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["claims"],
  properties: {
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "citations"],
        properties: {
          text: { type: "string" },
          citations: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["kind"],
              properties: {
                kind: { type: "string", enum: ["section", "fact", "metric"] },
                accession: { type: "string" }, item: { type: "string" }, quote: { type: "string" },
                factId: { type: "string" }, metric: { type: "string" }, end: { type: "string" },
              },
            },
          },
        },
      },
    },
  },
} as const;

export async function verifyContext(store: FilingsStore, cik: string, modelRows: ModelRow[] | null): Promise<VerifyContext> {
  const filings: VerifyContext["filings"] = new Map();
  for (const filing of store.index.filings.filter((f) => f.cik === cik)) {
    try {
      filings.set(filing.accession, { filing, text: filingText(await store.documentText(filing), filing.document) });
    } catch (error) {
      filings.set(filing.accession, { filing, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const raw = await store.facts(cik);
  const facts = new Map<string, Fact>(raw ? flattenFacts(raw).facts.map((f) => [f.id, f]) : []);
  return { filings, facts, modelRows };
}

export async function runResearch(input: {
  io: DomainIo; store: FilingsStore; company: string; question: string; model: string; financialModel?: string;
}): Promise<ResearchDraft & { requestsSent: number }> {
  const company = input.store.requireCompany(input.company);
  let modelRows: ModelRow[] | null = null;
  if (input.financialModel) {
    const saved = input.store.index.models.find((m) => m.name === input.financialModel);
    if (!saved) throw new DomainError("not_found", `There is no saved financial model ${input.financialModel}.`);
    const raw = await input.store.facts(company.cik);
    if (!raw) throw new DomainError("not_found", `No company facts are stored for ${company.name}.`);
    modelRows = runModel(saved.definition, flattenFacts(raw).facts, 3);
  }
  const ctx = await verifyContext(input.store, company.cik, modelRows);
  const candidates: { filing: StoredFiling; item: string; text: string }[] = [];
  for (const entry of ctx.filings.values()) {
    if ("error" in entry) continue;
    for (const section of entry.filing.sections) {
      for (const text of passages(sectionText(entry.text, section))) candidates.push({ filing: entry.filing, item: section.id, text });
    }
  }
  const chosen = rankByBm25(input.question, candidates.map((c) => c.text), MAX_PASSAGES).map((i) => candidates[i]!);
  if (chosen.length === 0 && !modelRows) throw new DomainError("not_found", "No stored filing passage matches the question; fetch or import filings first.");
  const passageText = chosen
    .map((c, n) => `[P${n + 1}] accession ${c.filing.accession} (${c.filing.form}, filed ${c.filing.filed}) ${c.item}:\n${c.text}`)
    .join("\n\n");
  const modelText = modelRows
    ? modelRows.map((r) => `Fiscal year ending ${r.end}: ${Object.entries(r.values).map(([id, v]) => `${id}=${v.value ?? "missing"}`).join(", ")}`).join("\n")
    : "";
  const reply = await requestDomainJson({
    ctx: input.io.ctx, deps: input.io.deps, workingDirectory: input.io.cwd, model: input.model, querySource: "filings_research",
    maxOutputTokens: 3000,
    system:
      "You write research notes from SEC filings. Every claim must cite its evidence. For a passage, cite " +
      '{"kind":"section","accession":...,"item":"Item 7","quote":"<words copied exactly from the passage, 20 to 200 characters>"}. ' +
      'For a financial model value, cite {"kind":"metric","metric":<id>,"end":<YYYY-MM-DD>}. Copy quotes verbatim; never paraphrase inside a quote. ' +
      'No investment advice and no price predictions. Reply with JSON only: {"claims":[{"text":...,"citations":[...]}]}, at most 6 claims.',
    user: `Question: ${input.question}\n\nPassages:\n${passageText || "(none)"}${modelText ? `\n\nFinancial model values:\n${modelText}` : ""}`,
    jsonSchema: CLAIMS_SCHEMA as unknown as Record<string, unknown>,
  });
  const parsed = reply.parsed as { claims?: unknown } | null;
  if (!parsed || !Array.isArray(parsed.claims)) {
    throw new DomainError("invalid_input", `The model did not return claims: ${reply.parseError ?? reply.text.slice(0, 200)}`);
  }
  const createdAt = new Date().toISOString();
  const claims: DraftClaim[] = parsed.claims.map((raw, n) => {
    const c = raw as { text?: unknown; citations?: unknown };
    const citations = (Array.isArray(c.citations) ? c.citations : []).map(parseCitation);
    const claim = verifyClaim({ id: `c${n + 1}`, text: String(c.text ?? ""), citations: citations.filter((x) => x !== null) }, ctx);
    if (citations.some((x) => x === null)) return { ...claim, status: "withheld", reasons: [...claim.reasons, "a citation has an unknown shape"] };
    return claim;
  });
  const draft: ResearchDraft = {
    id: shortId("draft", `${company.cik}#${input.question}#${createdAt}`),
    cik: company.cik, question: input.question, model: input.model, financialModel: input.financialModel ?? null, modelRows, createdAt,
    passages: chosen.map((c) => ({ accession: c.filing.accession, item: c.item, sha256: c.filing.sha256 })),
    claims,
  };
  input.store.index.drafts.push(draft);
  await input.store.save();
  return { ...draft, requestsSent: reply.requestsSent };
}

export async function reviewDraft(store: FilingsStore, draftId: string, accept: string[], reject: string[]): Promise<ResearchDraft> {
  const draft = store.index.drafts.find((d) => d.id === draftId);
  if (!draft) throw new DomainError("not_found", `There is no draft ${draftId}.`);
  for (const id of [...accept, ...reject]) {
    const claim = draft.claims.find((c) => c.id === id);
    if (!claim) throw new DomainError("not_found", `Draft ${draftId} has no claim ${id}.`);
    if (claim.status === "withheld") throw new DomainError("refused", `Claim ${id} is withheld (${claim.reasons.join("; ")}) and cannot be accepted or rejected.`);
    claim.status = accept.includes(id) ? "accepted" : "rejected";
  }
  await store.save();
  return draft;
}

export async function draftReport(store: FilingsStore, draftId: string): Promise<string> {
  const draft = store.index.drafts.find((d) => d.id === draftId);
  if (!draft) throw new DomainError("not_found", `There is no draft ${draftId}.`);
  const company = store.index.companies.find((c) => c.cik === draft.cik);
  const ctx = await verifyContext(store, draft.cik, null);
  const lines = [`# ${company?.name ?? draft.cik}: ${draft.question}`, "", `_${NOT_ADVICE}_`, ""];
  for (const claim of draft.claims.filter((c) => c.status === "accepted")) {
    lines.push(`- ${claim.text}`);
    for (const c of claim.citations) {
      if (c.kind === "section") {
        const f = ctx.filings.get(c.accession)?.filing;
        lines.push(`  - ${c.accession} (${f?.form ?? "?"}, filed ${f?.filed ?? "?"}), ${c.item}: “${c.quote.trim()}”${f?.url ? ` <${f.url}>` : ""}`);
      } else if (c.kind === "fact") {
        const fact = ctx.facts.get(c.factId);
        lines.push(`  - Fact ${c.factId}${fact ? `: ${fact.value} ${fact.unit} (${fact.form} filed ${fact.filed})` : ""}`);
      } else {
        const v = draft.modelRows?.find((r) => r.end === c.end)?.values[c.metric];
        lines.push(`  - Model ${draft.financialModel ?? "?"}: ${c.metric} = ${v?.value ?? "?"} for the fiscal year ending ${c.end}, from ${v?.factIds.join(", ") || "?"}`);
      }
    }
  }
  const count = (s: DraftClaim["status"]) => draft.claims.filter((c) => c.status === s).length;
  lines.push("", `Accepted ${count("accepted")}; pending review ${count("proposed")}; rejected ${count("rejected")}; withheld (citation did not resolve) ${count("withheld")}.`);
  return `${lines.join("\n")}\n`;
}
