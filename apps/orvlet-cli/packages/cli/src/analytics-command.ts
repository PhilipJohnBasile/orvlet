// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet analytics` (specs/local-semantic-analytics.md): a local semantic model over SQLite, CSV
// and Parquet files the user selects, validated analyses and refreshable dashboard files.
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import { askAnalytics } from "./analytics/analyticsAsk.js";
import { renderDashboard } from "./analytics/analyticsDashboard.js";
import type { Analysis, SemanticModel } from "./analytics/analyticsModel.js";
import { AnalyticsWorkspace, type RunResult } from "./analytics/analyticsWorkspace.js";
import type { RunDependencies } from "./cli-types.js";
import { domainIo, need, runDomain, type DomainIo } from "./domain-workspace/command.js";
import { DomainError, writePrivateFile } from "./domain-workspace/store.js";

export const ANALYTICS_USAGE = `Usage:
  orvlet analytics source add <name> <file.csv|file.parquet|file.sqlite> [--table T]...
  orvlet analytics source list | source refresh <name> | source revoke <name> | source allow <name>
  orvlet analytics model set <model.json> | model show [--version N] | model history
  orvlet analytics analysis save <analysis.json> | analysis run <name|analysis.json> | analysis list
  orvlet analytics ask <question> --model <provider/model> [--save <name>]
  orvlet analytics dashboard save <name> --analysis <a> [--analysis <b>]...
  orvlet analytics dashboard render|refresh <name> --out <file.html>
  Add --json to any command for machine-readable output.

Files are only read; queries run on an in-memory copy. Data stays in ~/.orvlet/cli/analytics/.
`;

function formatResult(r: RunResult): string {
  const cols = [...r.analysis.dimensions, ...r.analysis.metrics];
  return [
    cols.join("\t"),
    ...r.rows.map((row) => cols.map((c) => String(row[c] ?? "")).join("\t")),
    "",
    `Model version ${r.modelVersion}. SQL:\n${r.sql}`,
    `Lineage: ${r.lineage.map((l) => `${l.source}/${l.table} ${l.rows} rows sha256 ${l.sha256.slice(0, 12)}… (${l.status})`).join("; ")}`,
    ...r.warnings,
  ].join("\n");
}

const readJson = async (io: DomainIo, file: string | undefined, what: string) =>
  JSON.parse(await readFile(io.path(need(file, `${what} needs a JSON file.`)), "utf8")) as unknown;

export async function runAnalyticsCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const [group, ...rest] = argv;
  if (!group || group === "--help" || group === "-h") {
    ctx.stdout.write(ANALYTICS_USAGE);
    return group ? 0 : 1;
  }
  return await runDomain(ctx, ANALYTICS_USAGE, async () => {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { json: { type: "boolean" }, table: { type: "string", multiple: true }, version: { type: "string" }, model: { type: "string" }, save: { type: "string" }, analysis: { type: "string", multiple: true }, out: { type: "string" } },
    });
    const io = domainIo(ctx, deps, values.json === true);
    const ws = await AnalyticsWorkspace.open(io.env);
    const [sub, arg] = positionals;
    if (group === "source") {
      if (sub === "add") {
        const s = await ws.addSource(need(arg, "source add needs a name."), io.path(need(positionals[2], "source add needs a file.")), values.table ?? []);
        io.out(s, `Registered ${s.name} (${s.kind}, sha256 ${s.sha256.slice(0, 12)}…): ${s.tables.map((t) => `${t.name} ${t.rows} rows [${t.columns.map((c) => `${c.name}:${c.type}`).join(", ")}]`).join("; ")}`);
      } else if (sub === "list") {
        const list = await ws.sourceStatuses();
        io.out(list, list.map((s) => `${s.name}  ${s.kind}  ${s.path}  ${s.status}  ${s.allowed ? "allowed" : `revoked ${s.revokedAt}`}`).join("\n") || "No sources.");
      } else if (sub === "refresh" || sub === "revoke" || sub === "allow") {
        const s = sub === "refresh" ? await ws.refreshSource(need(arg, "needs a source name.")) : await ws.setAccess(need(arg, "needs a source name."), sub === "allow");
        io.out(s, `${s.name}: ${sub === "refresh" ? `re-registered, sha256 ${s.sha256.slice(0, 12)}…` : s.allowed ? "access allowed" : "access revoked; nothing reads it until source allow"}`);
      } else throw new DomainError("invalid_input", "source needs add, list, refresh, revoke or allow.");
      return 0;
    }
    if (group === "model") {
      if (sub === "set") {
        const r = await ws.setModel((await readJson(io, arg, "model set")) as SemanticModel);
        io.out(r, [`Saved semantic model version ${r.version}: ${r.changes.join(", ")}.`, ...r.warnings.map((w) => `Warning: ${w}`)].join("\n"));
      } else if (sub === "show") {
        const m = ws.currentModel(values.version ? Number(values.version) : undefined);
        io.out(m, JSON.stringify(m.model, null, 2));
      } else if (sub === "history") {
        io.out(ws.data.models.map(({ model: _m, ...rest2 }) => rest2), ws.data.models.map((m) => `v${m.version}  ${m.savedAt}  ${m.changes.join(", ")}`).join("\n") || "No model versions.");
      } else throw new DomainError("invalid_input", "model needs set, show or history.");
      return 0;
    }
    if (group === "analysis") {
      if (sub === "save") {
        const saved = await ws.saveAnalysis((await readJson(io, arg, "analysis save")) as Analysis);
        io.out(saved, `Saved analysis ${saved.name} against model version ${saved.modelVersion}.`);
      } else if (sub === "run") {
        const name = need(arg, "analysis run needs a name or file.");
        const analysis = name.endsWith(".json") ? ((await readJson(io, name, "analysis run")) as Analysis) : ws.savedAnalysis(name);
        const r = await ws.run(analysis);
        io.out(r, formatResult(r));
      } else if (sub === "list") {
        io.out(ws.data.analyses, ws.data.analyses.map((a) => `${a.name}  metrics ${a.analysis.metrics.join(",")}  by ${a.analysis.dimensions.join(",") || "-"}  (model v${a.modelVersion})`).join("\n") || "No analyses.");
      } else throw new DomainError("invalid_input", "analysis needs save, run or list.");
      return 0;
    }
    if (group === "ask") {
      const question = need(positionals.join(" ").trim(), "ask needs a question.");
      const r = await askAnalytics({ io, ws, question, model: need(values.model, "ask needs --model <provider/model>.") });
      if (r.errors.length) {
        io.out(r, `The proposed analysis is invalid and was not run:\n${JSON.stringify(r.proposal)}\n- ${r.errors.join("\n- ")}`);
        return 3;
      }
      if (values.save) await ws.saveAnalysis({ ...r.proposal!, name: values.save });
      io.out(r, `Proposed analysis: ${JSON.stringify(r.proposal)}\n${formatResult(r.result!)}${values.save ? `\nSaved as ${values.save}.` : ""}`);
      return 0;
    }
    if (group === "dashboard") {
      const name = need(arg, "dashboard needs a name.");
      if (sub === "save") {
        const d = await ws.saveDashboard(name, values.analysis ?? []);
        io.out(d, `Saved dashboard ${d.name} with ${d.analyses.join(", ")}.`);
        return 0;
      }
      if (sub !== "render" && sub !== "refresh") throw new DomainError("invalid_input", "dashboard needs save, render or refresh.");
      const out = io.path(need(values.out, `dashboard ${sub} needs --out <file.html>.`));
      const r = await ws.refreshDashboard(name);
      const at = r.dashboard.lastRefresh!.at;
      await writePrivateFile(out, renderDashboard({ name, modelVersion: r.results[0]?.result.modelVersion ?? 0, generatedAt: at, results: r.results, changes: r.changes }));
      io.out({ out, refreshedAt: at, changes: r.changes, previous: r.previous, results: r.results.map((x) => ({ name: x.name, rows: x.result.rows, lineage: x.result.lineage })) },
        [`Wrote ${out} (refreshed ${at}).`, ...(r.changes.length ? [`Changed since the last refresh: ${r.changes.join("; ")}`] : r.previous ? ["No source changed since the last refresh."] : [])].join("\n"));
      return 0;
    }
    throw new DomainError("invalid_input", `Unknown analytics command: ${group}`);
  });
}
