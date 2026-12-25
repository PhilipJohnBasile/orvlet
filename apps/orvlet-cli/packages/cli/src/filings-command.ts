// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet filings` (specs/filing-cited-research.md): company research from public SEC EDGAR filings
// fetched on request under the user's declared identity, or filings the user supplies.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { csv, domainIo, need, runDomain } from "./domain-workspace/command.js";
import { DomainError, readBoundedFile, writePrivateFile } from "./domain-workspace/store.js";
import { declaredUserAgent, fetchFromEdgar } from "./filings/filingsEdgar.js";
import { flattenFacts, runModel, validateModel } from "./filings/filingsFacts.js";
import { draftReport, reviewDraft, runResearch } from "./filings/filingsResearch.js";
import { filingText, findSection, sectionText, splitSections } from "./filings/filingsSections.js";
import { FilingsStore, padCik, type StoredFiling } from "./filings/filingsStore.js";

export const FILINGS_USAGE = `Usage:
  orvlet filings fetch <ticker|CIK> --user-agent "<name> <email>" [--forms 10-K,10-Q] [--limit N] [--accession A,B] [--no-documents]
  orvlet filings import <file.htm|file.txt> --cik C --accession A --form F --filed YYYY-MM-DD [--company N]
  orvlet filings import-facts <companyfacts.json>
  orvlet filings list [--json]
  orvlet filings sections <accession> [--json]
  orvlet filings section <accession> <item>
  orvlet filings model save <name> <definition.json> | model list | model run <name> <ticker|CIK> [--years N] [--json]
  orvlet filings research <ticker|CIK> --question <text> --model <provider/model> [--financial-model name] [--json]
  orvlet filings review <draft> [--accept c1,c2] [--reject c3]
  orvlet filings report <draft> [--out file.md]

Requests go to SEC EDGAR only on fetch, under the User-Agent you declare. Data stays in
~/.orvlet/cli/filings/. Research notes from public SEC filings; not investment advice.
`;

const MAX_DOCUMENT = 64 * 1024 * 1024;

export async function runFilingsCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const [action, ...rest] = argv;
  if (!action || action === "--help" || action === "-h") {
    ctx.stdout.write(FILINGS_USAGE);
    return action ? 0 : 1;
  }
  return await runDomain(ctx, FILINGS_USAGE, async () => {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: "boolean" }, "user-agent": { type: "string" }, forms: { type: "string" }, limit: { type: "string" },
        "no-documents": { type: "boolean" }, cik: { type: "string" }, accession: { type: "string" }, form: { type: "string" },
        filed: { type: "string" }, company: { type: "string" }, years: { type: "string" }, question: { type: "string" },
        model: { type: "string" }, "financial-model": { type: "string" }, accept: { type: "string" }, reject: { type: "string" },
        out: { type: "string" },
      },
    });
    const io = domainIo(ctx, deps, values.json === true);
    const store = await FilingsStore.open(io.env);
    switch (action) {
      case "fetch": {
        const company = need(positionals[0], "fetch needs a ticker or CIK.");
        const userAgent = declaredUserAgent(values["user-agent"], io.env); // refuses before any request
        const r = await fetchFromEdgar({
          store, company, userAgent, forms: values.forms ? csv(values.forms) : ["10-K"], limit: Math.max(1, Number(values.limit ?? 1) || 1), accessions: csv(values.accession),
          documents: values["no-documents"] !== true, env: io.env, onRequest: (url) => !io.json && ctx.stderr.write(`GET ${url}\n`),
        });
        io.out(r, `Stored ${r.name} (CIK ${r.cik}): company facts${r.filings.length ? ` and ${r.filings.join(", ")}` : ""} in ${r.requests.length} requests.`);
        return 0;
      }
      case "import": {
        const file = io.path(need(positionals[0], "import needs a filing file."));
        const accession = need(values.accession, "import needs --accession.");
        if (!/^\d{10}-\d{2}-\d{6}$/u.test(accession)) throw new DomainError("invalid_input", "--accession must look like 0000320193-24-000123.");
        const filed = need(values.filed, "import needs --filed YYYY-MM-DD.");
        if (!/^\d{4}-\d{2}-\d{2}$/u.test(filed)) throw new DomainError("invalid_input", "--filed must be YYYY-MM-DD.");
        const cik = padCik(need(values.cik, "import needs --cik."));
        const bytes = await readBoundedFile(file, MAX_DOCUMENT);
        const filing: StoredFiling = {
          accession, cik, form: need(values.form, "import needs --form."), filed, reportDate: null, document: basename(file),
          origin: "user", url: null, sha256: "", bytes: bytes.length, sections: [], storedAt: new Date().toISOString(),
        };
        filing.sha256 = await store.writeDocument(filing, bytes);
        filing.sections = splitSections(filingText(bytes.toString("utf8"), filing.document), filing.form);
        store.upsertFiling(filing);
        if (!store.company(cik)) store.upsertCompany({ cik, name: values.company ?? `CIK ${cik}`, tickers: [], factsSha256: null, factsOrigin: null });
        await store.save();
        io.out(filing, `Stored ${accession} (${filing.form}, ${filing.sections.length} Items, sha256 ${filing.sha256.slice(0, 12)}…).`);
        return 0;
      }
      case "import-facts": {
        const bytes = await readBoundedFile(io.path(need(positionals[0], "import-facts needs a file.")), MAX_DOCUMENT);
        const flat = flattenFacts(JSON.parse(bytes.toString("utf8")));
        const cik = padCik(flat.cik);
        const factsSha256 = await store.writeFacts(cik, bytes);
        store.upsertCompany({ cik, name: flat.name, tickers: store.company(cik)?.tickers ?? [], factsSha256, factsOrigin: "user" });
        await store.save();
        io.out({ cik, facts: flat.facts.length }, `Stored ${flat.facts.length} facts for ${flat.name} (CIK ${cik}).`);
        return 0;
      }
      case "list": {
        const { companies, filings, drafts } = store.index;
        io.out({ companies, filings: filings.map(({ sections, ...f }) => ({ ...f, items: sections.length })), drafts: drafts.map((d) => ({ id: d.id, question: d.question })) },
          [...companies.map((c) => `${c.cik}  ${c.name}  ${c.tickers.join(",")}  facts: ${c.factsOrigin ?? "none"}`),
            ...filings.map((f) => `  ${f.accession}  ${f.form}  filed ${f.filed}  ${f.origin}  ${f.sections.length} Items  sha256 ${f.sha256.slice(0, 12)}…`),
            ...drafts.map((d) => `  ${d.id}  ${d.question}`)].join("\n") || "Nothing stored.");
        return 0;
      }
      case "sections":
      case "section": {
        const filing = store.index.filings.find((f) => f.accession === need(positionals[0], `${action} needs an accession.`));
        if (!filing) throw new DomainError("not_found", `${positionals[0]} is not stored.`);
        if (action === "sections") {
          io.out(filing.sections, filing.sections.map((s) => `${s.id}  ${s.title}  (${s.end - s.start} characters)`).join("\n"));
          return 0;
        }
        const section = findSection(filing.sections, need(positionals[1], "section needs an Item."));
        if (!section) throw new DomainError("not_found", `${filing.accession} has no ${positionals[1]}.`);
        io.out({ ...section, text: sectionText(filingText(await store.documentText(filing), filing.document), section) },
          sectionText(filingText(await store.documentText(filing), filing.document), section));
        return 0;
      }
      case "model":
        return await modelCommand(io, store, positionals, values.years);
      case "research": {
        const draft = await runResearch({
          io, store, company: need(positionals[0], "research needs a ticker or CIK."), question: need(values.question, "research needs --question."),
          model: need(values.model, "research needs --model <provider/model>."), ...(values["financial-model"] ? { financialModel: values["financial-model"] } : {}),
        });
        io.out(draft, [`Draft ${draft.id} (${draft.requestsSent} model request):`,
          ...draft.claims.map((c) => `  ${c.id} [${c.status}] ${c.text}${c.reasons.length ? `\n      withheld: ${c.reasons.join("; ")}` : ""}`),
          `Review with: orvlet filings review ${draft.id} --accept <ids>`].join("\n"));
        return 0;
      }
      case "review": {
        const draft = await reviewDraft(store, need(positionals[0], "review needs a draft id."), csv(values.accept), csv(values.reject));
        io.out(draft, draft.claims.map((c) => `${c.id} [${c.status}] ${c.text}`).join("\n"));
        return 0;
      }
      case "report": {
        const text = await draftReport(store, need(positionals[0], "report needs a draft id."));
        if (values.out) await writePrivateFile(io.path(values.out), text);
        ctx.stdout.write(values.out ? `Wrote ${io.path(values.out)}\n` : text);
        return 0;
      }
      default:
        throw new DomainError("invalid_input", `Unknown filings command: ${action}`);
    }
  });
}

async function modelCommand(io: ReturnType<typeof domainIo>, store: FilingsStore, positionals: string[], years: string | undefined): Promise<number> {
  const [sub, name, arg] = positionals;
  if (sub === "list") {
    io.out(store.index.models, store.index.models.map((m) => `${m.name}  ${m.definition.metrics.map((x) => x.id).join(", ")}`).join("\n") || "No saved models.");
    return 0;
  }
  if (sub === "save") {
    const definition = validateModel(JSON.parse(await readFile(io.path(need(arg, "model save needs <name> <definition.json>.")), "utf8")));
    const saved = { name: need(name, "model save needs a name."), definition: { ...definition, name: name! }, savedAt: new Date().toISOString() };
    store.index.models = [...store.index.models.filter((m) => m.name !== name), saved];
    await store.save();
    io.out(saved, `Saved model ${name} (${definition.metrics.length} metrics).`);
    return 0;
  }
  if (sub === "run") {
    const saved = store.index.models.find((m) => m.name === need(name, "model run needs a model name."));
    if (!saved) throw new DomainError("not_found", `There is no saved model ${name}.`);
    const company = store.requireCompany(need(arg, "model run needs a ticker or CIK."));
    const raw = await store.facts(company.cik);
    if (!raw) throw new DomainError("not_found", `No company facts are stored for ${company.name}.`);
    const rows = runModel(saved.definition, flattenFacts(raw).facts, Math.max(1, Number(years ?? 3) || 3));
    io.out({ company: company.name, cik: company.cik, model: saved.name, rows }, rows.map((r) =>
      `${r.end}\n${Object.entries(r.values).map(([id, v]) => `  ${id}: ${v.value ?? "missing"}${v.missing.length ? ` (missing ${v.missing.join(", ")})` : ""}  <- ${v.factIds.join(", ")}`).join("\n")}`).join("\n"));
    return 0;
  }
  throw new DomainError("invalid_input", "model needs save, list or run.");
}
