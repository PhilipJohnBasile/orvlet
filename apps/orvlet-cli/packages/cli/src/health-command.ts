// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet health` (specs/health-record-timeline.md): a private timeline from the user's own Apple
// Health, FHIR and C-CDA exports. No portal, no EHR connection, no account.
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { domainIo, need, runDomain } from "./domain-workspace/command.js";
import { DomainError } from "./domain-workspace/store.js";
import { askHealthQuestion } from "./health/healthAsk.js";
import { formatItem, type CorrectionField } from "./health/healthModel.js";
import { HealthWorkspace } from "./health/healthWorkspace.js";

export const HEALTH_USAGE = `Usage:
  orvlet health import <export.xml|resource.json|document.xml>
  orvlet health sources [--json]                  Each source with its hash status (ok, changed, missing).
  orvlet health timeline [--from D] [--to D] [--category C] [--all] [--json]
  orvlet health show <item> [--json]              Values, provenance and correction history.
  orvlet health correct <item> --field value|unit|effective|display --to <value> --reason <text>
  orvlet health revert <item> --field <field>
  orvlet health exclude <item> --reason <text>    Hide an item from the timeline and every chat.
  orvlet health include <item>
  orvlet health grant <chat> [--category C]...    Let one chat (task id) read records.
  orvlet health revoke <chat>
  orvlet health grants [--json]                   Grants and the access log.
  orvlet health context --task <chat>             What a granted chat may read.
  orvlet health ask --task <chat> --model <provider/model> <question>
  orvlet health delete-source <source>
  orvlet health delete-all --yes

Data stays in ~/.orvlet/cli/health/workspace.json (private to you). Nothing is fetched.
`;

const FIELDS: readonly CorrectionField[] = ["value", "unit", "effective", "display"];

export async function runHealthCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const [action, ...rest] = argv;
  if (!action || action === "--help" || action === "-h") {
    ctx.stdout.write(HEALTH_USAGE);
    return action ? 0 : 1;
  }
  return await runDomain(ctx, HEALTH_USAGE, async () => {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: "boolean" }, all: { type: "boolean" }, yes: { type: "boolean" },
        from: { type: "string" }, to: { type: "string" }, category: { type: "string", multiple: true },
        field: { type: "string" }, reason: { type: "string" }, task: { type: "string" }, model: { type: "string" },
      },
    });
    const io = domainIo(ctx, deps, values.json === true);
    const ws = await HealthWorkspace.open(io.env);
    const field = (): CorrectionField => {
      const f = need(values.field, "--field is needed.") as CorrectionField;
      if (!FIELDS.includes(f)) throw new DomainError("invalid_input", `--field must be one of ${FIELDS.join(", ")}.`);
      return f;
    };
    switch (action) {
      case "import": {
        const s = await ws.importFile(io.path(need(positionals[0], "import needs a file.")));
        const skipped = Object.entries(s.skipped).map(([reason, n]) => `\n  skipped ${n}: ${reason}`).join("");
        io.out(s, `Imported ${s.id} (${s.kind}, ${s.fileName}, sha256 ${s.sha256.slice(0, 12)}…): ${s.entryCount} entries.${skipped}`);
        return 0;
      }
      case "sources": {
        const list = await ws.sourceStatuses();
        io.out(list, list.length === 0 ? "No health sources." : list.map((s) => `${s.id}  ${s.kind}  ${s.fileName}  ${s.entryCount} entries  ${s.status}  sha256 ${s.sha256}`).join("\n"));
        return 0;
      }
      case "timeline": {
        const items = ws.timeline({ from: values.from, to: values.to, category: values.category?.[0], includeExcluded: values.all === true });
        io.out(items, items.length === 0 ? "The timeline is empty." : items.map(formatItem).join("\n"));
        return 0;
      }
      case "show": {
        const item = ws.item(need(positionals[0], "show needs an item id."));
        const history = ws.history(item.id);
        io.out({ item, history }, `${formatItem(item)}\n${history.map((h) => `  ${h.at} ${h.kind}${h.field ? ` ${h.field}` : ""}${h.from !== undefined ? ` from ${h.from}` : ""}${h.to !== undefined ? ` to ${h.to}` : ""}${h.reason ? ` (${h.reason})` : ""}`).join("\n")}`);
        return 0;
      }
      case "correct": {
        const item = await ws.correct(need(positionals[0], "correct needs an item id."), field(), need(values.to, "correct needs --to."), values.reason ?? "");
        io.out(item, `Corrected: ${formatItem(item)}`);
        return 0;
      }
      case "revert": {
        const item = await ws.revert(need(positionals[0], "revert needs an item id."), field());
        io.out(item, `Reverted: ${formatItem(item)}`);
        return 0;
      }
      case "exclude":
      case "include": {
        const item = await ws.setExcluded(need(positionals[0], `${action} needs an item id.`), action === "exclude", values.reason ?? "");
        io.out(item, `${action === "exclude" ? "Excluded" : "Included"}: ${formatItem(item)}`);
        return 0;
      }
      case "grant": {
        const g = await ws.grant(need(positionals[0], "grant needs a chat (task) id."), values.category ?? []);
        io.out(g, `Chat ${g.taskId} may read ${g.categories.length ? g.categories.join(", ") : "all"} health records until revoked.`);
        return 0;
      }
      case "revoke": {
        const chat = need(positionals[0], "revoke needs a chat (task) id.");
        await ws.revoke(chat);
        io.out({ taskId: chat, revoked: true }, `Chat ${chat} can no longer read health records.`);
        return 0;
      }
      case "grants": {
        const { grants, accessLog } = ws.data;
        io.out({ grants, accessLog }, [
          ...grants.map((g) => `${g.taskId}  ${g.categories.length ? g.categories.join(",") : "all"}  granted ${g.grantedAt}${g.revokedAt ? `  revoked ${g.revokedAt}` : "  active"}`),
          ...accessLog.map((a) => `  read by ${a.taskId} at ${a.at}: ${a.items} items (${a.purpose})`),
        ].join("\n") || "No grants.");
        return 0;
      }
      case "context": {
        const items = await ws.readForChat(need(values.task, "context needs --task."), "context");
        io.out(items, items.map(formatItem).join("\n") || "No granted records.");
        return 0;
      }
      case "ask": {
        const task = need(values.task, "ask needs --task.");
        const question = need(positionals.join(" ").trim(), "ask needs a question.");
        const model = need(values.model, "ask needs --model <provider/model>.");
        const items = await ws.readForChat(task, "ask"); // refused before any model request
        const answer = await askHealthQuestion({ io, items, question, model });
        io.out(answer, answer.text);
        return 0;
      }
      case "delete-source": {
        const r = await ws.deleteSource(need(positionals[0], "delete-source needs a source id."));
        io.out(r, `Deleted ${r.entries} entries; ${r.correctionsMoved} corrected items kept on another source, ${r.correctionsRemoved} corrections removed.`);
        return 0;
      }
      case "delete-all": {
        if (values.yes !== true) throw new DomainError("refused", "delete-all removes every health record, correction and grant; repeat with --yes.");
        await ws.deleteAll();
        io.out({ deleted: true }, "Deleted the health workspace.");
        return 0;
      }
      default:
        throw new DomainError("invalid_input", `Unknown health command: ${action}\n\n${HEALTH_USAGE}`);
    }
  });
}
