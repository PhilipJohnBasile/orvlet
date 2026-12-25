// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The analytics workspace owner (specs/local-semantic-analytics.md): sources with access, model
// versions, saved analyses and dashboards in one private JSON store; runs on an in-memory copy.
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DomainError, cliStoreRoot, readJsonFile, recordedFileStatus, sha256File, sha256Text, writeJsonFile, type FileStatus } from "../domain-workspace/store.js";
import { compileAnalysis, modelErrors, type Analysis, type ModelTable, type SemanticModel } from "./analyticsModel.js";
import { describeSource, loadIntoMemory, quoteIdent, readSourceTables, sourceKind, type SourceKind, type TableSchema } from "./analyticsSources.js";

export interface RegisteredSource {
  name: string; path: string; kind: SourceKind; sha256: string; bytes: number; tables: TableSchema[];
  allowed: boolean; addedAt: string; revokedAt: string | null;
}
export interface Lineage { source: string; path: string; sha256: string; registeredSha256: string; status: FileStatus; table: string; rows: number }
export interface RunResult { analysis: Analysis; modelVersion: number; sql: string; rows: Record<string, unknown>[]; lineage: Lineage[]; warnings: string[] }
export interface Dashboard { name: string; analyses: string[]; lastRefresh: { at: string; sources: Record<string, string>; resultSha256: string } | null }
interface AnalyticsStore {
  format: "orvlet.analytics"; version: 1;
  sources: RegisteredSource[];
  models: { version: number; model: SemanticModel; savedAt: string; changes: string[] }[];
  analyses: { name: string; analysis: Analysis; modelVersion: number; savedAt: string }[];
  dashboards: Dashboard[];
}
const empty = (): AnalyticsStore => ({ format: "orvlet.analytics", version: 1, sources: [], models: [], analyses: [], dashboards: [] });

function diffModel(a: SemanticModel | undefined, b: SemanticModel): string[] {
  if (!a) return ["first version"];
  const out: string[] = [];
  for (const key of ["tables", "dimensions", "metrics"] as const) {
    const before = new Map(a[key].map((x) => [x.name, JSON.stringify(x)]));
    const after = new Map(b[key].map((x) => [x.name, JSON.stringify(x)]));
    for (const [n, v] of after) if (!before.has(n)) out.push(`added ${key.slice(0, -1)} ${n}`); else if (before.get(n) !== v) out.push(`changed ${key.slice(0, -1)} ${n}`);
    for (const n of before.keys()) if (!after.has(n)) out.push(`removed ${key.slice(0, -1)} ${n}`);
  }
  const joins = (m: SemanticModel) => new Set(m.joins.map((j) => `${j.from}->${j.to}`));
  for (const j of joins(b)) if (!joins(a).has(j)) out.push(`added join ${j}`);
  for (const j of joins(a)) if (!joins(b).has(j)) out.push(`removed join ${j}`);
  return out.length ? out : ["no change"];
}

export class AnalyticsWorkspace {
  private constructor(private readonly path: string, private readonly store: AnalyticsStore) {}

  static async open(env: NodeJS.ProcessEnv): Promise<AnalyticsWorkspace> {
    const path = join(cliStoreRoot(env), "analytics", "workspace.json");
    return new AnalyticsWorkspace(path, await readJsonFile(path, empty));
  }
  private async save() {
    await writeJsonFile(this.path, this.store);
  }
  get data(): Readonly<AnalyticsStore> {
    return this.store;
  }

  source(name: string): RegisteredSource {
    const s = this.store.sources.find((x) => x.name === name);
    if (!s) throw new DomainError("not_found", `There is no source ${name}.`);
    return s;
  }

  async addSource(name: string, file: string, tables: string[]): Promise<RegisteredSource> {
    if (!/^[A-Za-z][\w-]*$/u.test(name)) throw new DomainError("invalid_input", "A source name uses letters, digits, - and _.");
    if (this.store.sources.some((s) => s.name === name)) throw new DomainError("conflict", `A source named ${name} exists; use source refresh.`);
    const path = resolve(file);
    const kind = sourceKind(path);
    const d = await describeSource(path, kind, tables);
    const s: RegisteredSource = { name, path, kind, ...d, allowed: true, addedAt: new Date().toISOString(), revokedAt: null };
    this.store.sources.push(s);
    await this.save();
    return s;
  }
  async refreshSource(name: string): Promise<RegisteredSource> {
    const s = this.source(name);
    Object.assign(s, await describeSource(s.path, s.kind, s.kind === "sqlite" ? s.tables.map((t) => t.name) : []));
    await this.save();
    return s;
  }
  async setAccess(name: string, allowed: boolean): Promise<RegisteredSource> {
    const s = this.source(name);
    s.allowed = allowed;
    s.revokedAt = allowed ? null : new Date().toISOString();
    await this.save();
    return s;
  }
  async sourceStatuses() {
    return await Promise.all(this.store.sources.map(async (s) => ({ ...s, status: await recordedFileStatus(s.path, s.sha256) })));
  }

  private schemaLookup(requireAllowed: boolean) {
    return (t: ModelTable) => {
      const s = this.store.sources.find((x) => x.name === t.source);
      if (!s || (requireAllowed && !s.allowed)) return undefined;
      return s.tables.find((x) => x.name === (t.table ?? "data")) ?? (s.tables.length === 1 && !t.table ? s.tables[0] : undefined);
    };
  }
  currentModel(version?: number) {
    const m = version ? this.store.models.find((x) => x.version === version) : this.store.models.at(-1);
    if (!m) throw new DomainError("not_found", version ? `There is no model version ${version}.` : "No semantic model is set; use model set.");
    return m;
  }

  /** Loads the model tables an analysis needs into a fresh in-memory database, refusing revoked or missing sources. */
  private async loadTables(model: SemanticModel, names: string[]): Promise<{ db: DatabaseSync; lineage: Lineage[] }> {
    const db = new DatabaseSync(":memory:");
    const lineage: Lineage[] = [];
    try {
      for (const name of names) {
        const t = model.tables.find((x) => x.name === name)!;
        const s = this.store.sources.find((x) => x.name === t.source);
        if (!s) throw new DomainError("not_found", `Table ${name}: source ${t.source} is not registered.`);
        if (!s.allowed) throw new DomainError("permission", `Access to source ${s.name} was revoked on ${s.revokedAt}; allow it again with: orvlet analytics source allow ${s.name}`);
        const status = await recordedFileStatus(s.path, s.sha256);
        if (status === "missing") throw new DomainError("refused", `Source ${s.name} is missing (${s.path}).`);
        const sha256 = await sha256File(s.path);
        const [loaded] = await readSourceTables(s.path, s.kind, s.kind === "sqlite" ? [t.table ?? "data"] : []);
        loadIntoMemory(db, name, loaded!);
        lineage.push({ source: s.name, path: s.path, sha256, registeredSha256: s.sha256, status, table: t.table ?? loaded!.schema.name, rows: loaded!.schema.rows });
      }
      return { db, lineage };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  async setModel(model: SemanticModel): Promise<{ version: number; warnings: string[]; changes: string[] }> {
    const errors = modelErrors(model, this.schemaLookup(true));
    if (errors.length) throw new DomainError("invalid_input", `The model is invalid:\n- ${errors.join("\n- ")}`);
    const warnings: string[] = [];
    const joined = [...new Set(model.joins.flatMap((j) => [j.from.split(".")[0]!, j.to.split(".")[0]!]))];
    if (joined.length) {
      const { db } = await this.loadTables(model, joined);
      try {
        for (const j of model.joins) {
          const [ft, fc] = j.from.split(".") as [string, string];
          const [tt, tc] = j.to.split(".") as [string, string];
          const dup = db.prepare(`SELECT COUNT(*) AS n FROM (SELECT ${quoteIdent(tc)} FROM ${quoteIdent(tt)} WHERE ${quoteIdent(tc)} IS NOT NULL GROUP BY 1 HAVING COUNT(*) > 1)`).get() as { n: number };
          if (dup.n > 0) errors.push(`Join ${j.from} -> ${j.to}: ${tt}.${tc} is not unique (${dup.n} duplicated keys), so the join would multiply ${ft} rows.`);
          const orphan = db.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN b.${quoteIdent(tc)} IS NULL THEN 1 ELSE 0 END) AS o FROM ${quoteIdent(ft)} AS a LEFT JOIN (SELECT DISTINCT ${quoteIdent(tc)} FROM ${quoteIdent(tt)}) AS b ON a.${quoteIdent(fc)} = b.${quoteIdent(tc)} WHERE a.${quoteIdent(fc)} IS NOT NULL`).get() as { n: number; o: number | null };
          if ((orphan.o ?? 0) > 0) warnings.push(`Join ${j.from} -> ${j.to}: ${orphan.o} of ${orphan.n} ${ft} rows have no match.`);
        }
      } finally {
        db.close();
      }
    }
    if (errors.length) throw new DomainError("invalid_input", `The model is invalid:\n- ${errors.join("\n- ")}`);
    const version = (this.store.models.at(-1)?.version ?? 0) + 1;
    const changes = diffModel(this.store.models.at(-1)?.model, model);
    this.store.models.push({ version, model, savedAt: new Date().toISOString(), changes });
    await this.save();
    return { version, warnings, changes };
  }

  validate(analysis: Analysis) {
    const { model, version } = this.currentModel();
    // Access is enforced when the tables are loaded, so a revoked source is refused by name.
    return { ...compileAnalysis(model, this.schemaLookup(false), structuredClone(analysis)), version, model };
  }

  async run(analysis: Analysis): Promise<RunResult> {
    const { errors, compiled, version, model } = this.validate(analysis);
    if (errors.length || !compiled) throw new DomainError("invalid_input", `The analysis is invalid:\n- ${errors.join("\n- ")}`);
    const { db, lineage } = await this.loadTables(model, compiled.tables);
    try {
      const rows = db.prepare(compiled.sql).all(...compiled.params) as Record<string, unknown>[];
      const warnings = lineage.filter((l) => l.status === "changed").map((l) => `Source ${l.source} changed since it was registered (${l.registeredSha256.slice(0, 12)}… -> ${l.sha256.slice(0, 12)}…).`);
      return { analysis, modelVersion: version, sql: compiled.sql, rows, lineage, warnings };
    } finally {
      db.close();
    }
  }

  async saveAnalysis(analysis: Analysis) {
    if (!analysis.name || !/^[A-Za-z][\w-]*$/u.test(analysis.name)) throw new DomainError("invalid_input", "A saved analysis needs a name (letters, digits, - and _).");
    const { errors, version } = this.validate(analysis);
    if (errors.length) throw new DomainError("invalid_input", `The analysis is invalid:\n- ${errors.join("\n- ")}`);
    const saved = { name: analysis.name, analysis, modelVersion: version, savedAt: new Date().toISOString() };
    this.store.analyses = [...this.store.analyses.filter((a) => a.name !== analysis.name), saved];
    await this.save();
    return saved;
  }
  savedAnalysis(name: string): Analysis {
    const a = this.store.analyses.find((x) => x.name === name);
    if (!a) throw new DomainError("not_found", `There is no saved analysis ${name}.`);
    return a.analysis;
  }

  async saveDashboard(name: string, analyses: string[]): Promise<Dashboard> {
    if (!name || analyses.length === 0) throw new DomainError("invalid_input", "dashboard save needs a name and at least one --analysis.");
    analyses.forEach((a) => this.savedAnalysis(a));
    const d: Dashboard = { name, analyses, lastRefresh: null };
    this.store.dashboards = [...this.store.dashboards.filter((x) => x.name !== name), d];
    await this.save();
    return d;
  }
  dashboard(name: string): Dashboard {
    const d = this.store.dashboards.find((x) => x.name === name);
    if (!d) throw new DomainError("not_found", `There is no dashboard ${name}.`);
    return d;
  }

  /** Runs every analysis of a dashboard; records the refresh and what changed since the last one. */
  async refreshDashboard(name: string): Promise<{ dashboard: Dashboard; results: { name: string; result: RunResult }[]; changes: string[]; previous: Dashboard["lastRefresh"] }> {
    const d = this.dashboard(name);
    const results: { name: string; result: RunResult }[] = [];
    for (const a of d.analyses) results.push({ name: a, result: await this.run(this.savedAnalysis(a)) });
    const sources: Record<string, string> = {};
    for (const r of results) for (const l of r.result.lineage) sources[l.source] = l.sha256;
    const previous = d.lastRefresh;
    const changes = previous ? Object.entries(sources).filter(([s, h]) => previous.sources[s] && previous.sources[s] !== h).map(([s, h]) => `${s}: ${previous.sources[s]} -> ${h}`) : [];
    d.lastRefresh = { at: new Date().toISOString(), sources, resultSha256: sha256Text(JSON.stringify(results.map((r) => r.result.rows))) };
    await this.save();
    return { dashboard: d, results, changes, previous };
  }
}
