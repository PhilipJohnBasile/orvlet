// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet legal` (specs/legal-matter-research.md): matter-scoped research over public-domain
// authorities and the user's documents, with verified citations and human-reviewed drafts.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { domainIo, need, runDomain } from "./domain-workspace/command.js";
import { DomainError, readBoundedFile, writePrivateFile } from "./domain-workspace/store.js";
import { createDraft, exportMemo, findDraft, redline, searchPassages } from "./legal/legalDraft.js";
import { parseLegalFile } from "./legal/legalImport.js";
import { MatterStore, type DraftFilters, type LegalSourceKind, type PassageKind, type PlaybookRule } from "./legal/legalModel.js";

export const LEGAL_USAGE = `Usage:
  orvlet legal matter create <name> | matter list | matter delete <matter> --yes
  orvlet legal import <matter> <file> [--kind uslm|cap|courtlistener|document] [--jurisdiction J] [--court C] [--date D] [--title T]
  orvlet legal sources <matter> [--json]
  orvlet legal search <matter> <query> [--jurisdiction J] [--court C] [--from D] [--to D] [--kind statute|case|document] [--limit N]
  orvlet legal passage <matter> <passage>
  orvlet legal playbook set <matter> <playbook.json> | playbook show <matter>
  orvlet legal draft <matter> --question Q --model <provider/model> [--document <source>] [filters]
  orvlet legal review <matter> <draft> (--section N | --edit eN) (--approve | --reject)
  orvlet legal show <matter> <draft> [--json]
  orvlet legal export <matter> <draft> --out memo.md
  orvlet legal redline <matter> <draft> --out redline.md

Sources are public-domain authorities and your own documents. Drafts are for attorney review; nothing is filed or sent.
Data stays in ~/.orvlet/cli/legal/.
`;

const MAX_FILE = 32 * 1024 * 1024;

export async function runLegalCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const [action, ...rest] = argv;
  if (!action || action === "--help" || action === "-h") {
    ctx.stdout.write(LEGAL_USAGE);
    return action ? 0 : 1;
  }
  return await runDomain(ctx, LEGAL_USAGE, async () => {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: "boolean" }, yes: { type: "boolean" }, kind: { type: "string" }, jurisdiction: { type: "string" },
        court: { type: "string" }, date: { type: "string" }, title: { type: "string" }, from: { type: "string" }, to: { type: "string" },
        limit: { type: "string" }, question: { type: "string" }, model: { type: "string" }, document: { type: "string" },
        section: { type: "string" }, edit: { type: "string" }, approve: { type: "boolean" }, reject: { type: "boolean" }, out: { type: "string" },
      },
    });
    const io = domainIo(ctx, deps, values.json === true);
    const store = new MatterStore(io.env);
    const filters: DraftFilters = {
      ...(values.jurisdiction ? { jurisdiction: values.jurisdiction } : {}), ...(values.court ? { court: values.court } : {}),
      ...(values.from ? { from: values.from } : {}), ...(values.to ? { to: values.to } : {}),
      ...(values.kind && action !== "import" ? { kind: values.kind as PassageKind } : {}),
    };
    switch (action) {
      case "matter": {
        const [sub, name] = positionals;
        if (sub === "create") {
          const m = await store.create(need(name, "matter create needs a name."));
          io.out(m, `Created matter ${m.id} (${m.name}).`);
        } else if (sub === "list") {
          const all = await store.list();
          io.out(all.map((m) => ({ id: m.id, name: m.name, sources: m.sources.length, drafts: m.drafts.length })),
            all.map((m) => `${m.id}  ${m.name}  ${m.sources.length} sources  ${m.drafts.length} drafts`).join("\n") || "No matters.");
        } else if (sub === "delete") {
          const m = await store.open(need(name, "matter delete needs a matter."));
          if (values.yes !== true) throw new DomainError("refused", `Deleting ${m.name} removes its sources and drafts; repeat with --yes.`);
          await store.remove(m);
          io.out({ deleted: m.id }, `Deleted matter ${m.name}.`);
        } else throw new DomainError("invalid_input", "matter needs create, list or delete.");
        return 0;
      }
      case "import": {
        const matter = await store.open(need(positionals[0], "import needs a matter."));
        const file = io.path(need(positionals[1], "import needs a file."));
        const parsed = parseLegalFile(await readBoundedFile(file, MAX_FILE), file, {
          ...(values.kind ? { kind: values.kind as LegalSourceKind } : {}), ...(values.jurisdiction ? { jurisdiction: values.jurisdiction } : {}),
          ...(values.court ? { court: values.court } : {}), ...(values.date ? { date: values.date } : {}), ...(values.title ? { title: values.title } : {}),
        });
        if (matter.sources.some((s) => s.id === parsed.id)) throw new DomainError("conflict", `This file is already in ${matter.name} as ${parsed.id}.`);
        matter.sources.push({ ...parsed.source, id: parsed.id, importedAt: new Date().toISOString() });
        matter.passages.push(...parsed.passages);
        await store.save(matter);
        const s = parsed.source;
        io.out({ id: parsed.id, ...s, text: undefined }, `Imported ${parsed.id}: ${s.title} (${s.kind}; ${s.court || "no court"}; ${s.date || "no date"}): ${s.passageCount} passages. ${s.licence}`);
        return 0;
      }
      case "sources": {
        const matter = await store.open(need(positionals[0], "sources needs a matter."));
        io.out(matter.sources.map(({ text: _text, ...s }) => s), matter.sources.map((s) => `${s.id}  ${s.kind}  ${s.title}  ${s.court}  ${s.date}  ${s.passageCount} passages`).join("\n") || "No sources.");
        return 0;
      }
      case "search": {
        const matter = await store.open(need(positionals[0], "search needs a matter."));
        const hits = searchPassages(matter, need(positionals.slice(1).join(" ").trim(), "search needs a query."), filters, Math.max(1, Number(values.limit ?? 8) || 8));
        io.out(hits, hits.map((p) => `[${p.id}] ${p.citation} (${p.court || "document"}, ${p.date || "undated"})\n  ${p.text}`).join("\n") || "No passage matches.");
        return 0;
      }
      case "passage": {
        const matter = await store.open(need(positionals[0], "passage needs a matter."));
        const p = matter.passages.find((x) => x.id === positionals[1]);
        if (!p) throw new DomainError("not_found", `Matter ${matter.name} has no passage ${positionals[1] ?? ""}.`);
        io.out(p, `${p.citation}\n${p.text}`);
        return 0;
      }
      case "playbook": {
        const [sub, name, file] = positionals;
        const matter = await store.open(need(name, "playbook needs a matter."));
        if (sub === "set") {
          const raw = JSON.parse(await readFile(io.path(need(file, "playbook set needs a file.")), "utf8")) as { rules?: PlaybookRule[] };
          const rules = Array.isArray(raw.rules) ? raw.rules : [];
          if (rules.length === 0 || rules.some((r) => !r.id || !r.title || !r.instruction || (r.find !== undefined) !== (r.replaceWith !== undefined))) {
            throw new DomainError("invalid_input", "A playbook needs rules with id, title and instruction; find and replaceWith go together.");
          }
          matter.playbook = { rules };
          await store.save(matter);
        } else if (sub !== "show") throw new DomainError("invalid_input", "playbook needs set or show.");
        io.out(matter.playbook, (matter.playbook?.rules ?? []).map((r) => `${r.id}: ${r.title}${r.find ? ` (replace "${r.find}" with "${r.replaceWith}")` : ""}`).join("\n") || "No playbook.");
        return 0;
      }
      case "draft": {
        const matter = await store.open(need(positionals[0], "draft needs a matter."));
        const draft = await createDraft({
          io, matter, question: need(values.question, "draft needs --question."), model: need(values.model, "draft needs --model <provider/model>."),
          ...(values.document ? { document: values.document } : {}), filters,
        });
        await store.save(matter);
        io.out(draft, [`Draft ${draft.id} (${draft.requestsSent} model request), every section unreviewed:`,
          ...draft.sections.map((s, i) => `  section ${i + 1} "${s.heading}": ${s.paragraphs.filter((p) => p.kept).length} kept, ${s.paragraphs.filter((p) => !p.kept).length} withheld${s.paragraphs.filter((p) => !p.kept).map((p) => `\n      withheld: ${p.reasons.join("; ")}`).join("")}`),
          ...draft.edits.map((e) => `  edit ${e.id} [${e.status}] "${e.find}" -> "${e.replace}"${e.reasons.length ? ` (${e.reasons.join("; ")})` : ""}`)].join("\n"));
        return 0;
      }
      case "review": {
        const matter = await store.open(need(positionals[0], "review needs a matter."));
        const draft = findDraft(matter, need(positionals[1], "review needs a draft."));
        if (values.approve === values.reject) throw new DomainError("invalid_input", "review needs exactly one of --approve or --reject.");
        if (values.section) {
          const s = draft.sections[Number(values.section) - 1];
          if (!s) throw new DomainError("not_found", `Draft ${draft.id} has no section ${values.section}.`);
          s.review = values.approve ? "approved" : "rejected";
        } else if (values.edit) {
          const e = draft.edits.find((x) => x.id === values.edit);
          if (!e) throw new DomainError("not_found", `Draft ${draft.id} has no edit ${values.edit}.`);
          if (e.status === "withheld") throw new DomainError("refused", `Edit ${e.id} is withheld (${e.reasons.join("; ")}).`);
          e.status = values.approve ? "approved" : "rejected";
        } else throw new DomainError("invalid_input", "review needs --section N or --edit eN.");
        await store.save(matter);
        io.out(draft, `Recorded: ${values.section ? `section ${values.section}` : values.edit} ${values.approve ? "approved" : "rejected"}.`);
        return 0;
      }
      case "show": {
        const matter = await store.open(need(positionals[0], "show needs a matter."));
        const draft = findDraft(matter, need(positionals[1], "show needs a draft."));
        io.out(draft, draft.sections.map((s, i) => `${i + 1}. ${s.heading} [${s.review}]\n${s.paragraphs.map((p) => `   ${p.kept ? "kept" : "withheld"}: ${p.text}`).join("\n")}`).join("\n"));
        return 0;
      }
      case "export":
      case "redline": {
        const matter = await store.open(need(positionals[0], `${action} needs a matter.`));
        const draft = findDraft(matter, need(positionals[1], `${action} needs a draft.`));
        const out = io.path(need(values.out, `${action} needs --out.`));
        await writePrivateFile(out, action === "export" ? exportMemo(matter, draft) : redline(matter, draft));
        io.out({ wrote: out }, `Wrote ${out}`);
        return 0;
      }
      default:
        throw new DomainError("invalid_input", `Unknown legal command: ${action}`);
    }
  });
}
