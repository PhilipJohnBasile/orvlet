// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Semantic model and analysis validation and compilation (specs/local-semantic-analytics.md). Pure:
// the caller supplies table schemas; joins may only be followed many-to-one, so no join fans out.
import { quoteIdent, type ColumnType, type TableSchema } from "./analyticsSources.js";

export interface ModelTable { name: string; source: string; table?: string; primaryKey?: string[]; description?: string }
export interface Dimension { name: string; table: string; column: string; type?: ColumnType; grain?: "month" | "year"; description?: string }
export type AggregateKind = "sum" | "avg" | "min" | "max" | "count" | "count_distinct";
export interface MetricFilter { column: string; op: FilterOp; value: unknown }
export interface Metric { name: string; table?: string; agg?: AggregateKind; column?: string; filter?: MetricFilter; ratio?: [string, string]; description?: string }
export interface Join { from: string; to: string; relationship: "many_to_one" }
export interface SemanticModel { tables: ModelTable[]; dimensions: Dimension[]; metrics: Metric[]; joins: Join[] }
export type FilterOp = "=" | "!=" | ">" | ">=" | "<" | "<=" | "in" | "between";
export interface Analysis {
  name?: string;
  metrics: string[];
  dimensions: string[];
  filters?: { dimension: string; op: FilterOp; value: unknown }[];
  sort?: { by: string; direction?: "asc" | "desc" };
  limit?: number;
}

export type SchemaLookup = (table: ModelTable) => TableSchema | undefined;

const OPS: readonly FilterOp[] = ["=", "!=", ">", ">=", "<", "<=", "in", "between"];
const split = (ref: string): [string, string] => {
  const i = ref.indexOf(".");
  return [ref.slice(0, i), ref.slice(i + 1)];
};

export function columnType(model: SemanticModel, schemas: SchemaLookup, table: string, column: string): ColumnType | undefined {
  const t = model.tables.find((x) => x.name === table);
  return t ? schemas(t)?.columns.find((c) => c.name === column)?.type : undefined;
}

/** Structural and type errors of a model (data checks for join keys are run by the workspace). */
export function modelErrors(model: SemanticModel, schemas: SchemaLookup): string[] {
  const errors: string[] = [];
  if (!model || !Array.isArray(model.tables) || !Array.isArray(model.dimensions) || !Array.isArray(model.metrics) || !Array.isArray(model.joins ?? [])) {
    return ["A model needs tables, dimensions, metrics and joins arrays."];
  }
  model.joins ??= [];
  const names = new Set<string>();
  for (const t of model.tables) {
    if (names.has(t.name)) errors.push(`Table ${t.name} is defined twice.`);
    names.add(t.name);
    if (!schemas(t)) errors.push(`Table ${t.name}: source ${t.source}${t.table ? ` table ${t.table}` : ""} is not a registered, allowed source.`);
  }
  const col = (table: string, column: string, what: string) => {
    if (!names.has(table)) errors.push(`${what}: there is no table ${table}.`);
    else if (!columnType(model, schemas, table, column)) errors.push(`${what}: ${table} has no column ${column}.`);
  };
  for (const d of model.dimensions) col(d.table, d.column, `Dimension ${d.name}`);
  const metricNames = new Set(model.metrics.map((m) => m.name));
  for (const m of model.metrics) {
    if (m.ratio) {
      if (m.ratio.length !== 2 || !m.ratio.every((r) => metricNames.has(r) && r !== m.name)) errors.push(`Metric ${m.name}: a ratio needs two other metrics.`);
      continue;
    }
    if (!m.table || !m.agg) {
      errors.push(`Metric ${m.name} needs a table and agg (or a ratio).`);
      continue;
    }
    if (m.agg !== "count" && !m.column) errors.push(`Metric ${m.name}: ${m.agg} needs a column.`);
    if (m.column) col(m.table, m.column, `Metric ${m.name}`);
    const type = m.column ? columnType(model, schemas, m.table, m.column) : undefined;
    if ((m.agg === "sum" || m.agg === "avg") && type && type !== "integer" && type !== "real") errors.push(`Metric ${m.name}: ${m.agg} needs a numeric column; ${m.table}.${m.column} is ${type}.`);
    if (m.filter) col(m.table, m.filter.column, `Metric ${m.name} filter`);
  }
  for (const j of model.joins) {
    const [ft, fc] = split(j.from);
    const [tt, tc] = split(j.to);
    col(ft, fc, `Join ${j.from}`);
    col(tt, tc, `Join ${j.to}`);
    if (j.relationship !== "many_to_one") errors.push(`Join ${j.from} -> ${j.to}: only many_to_one joins are supported.`);
    const a = columnType(model, schemas, ft, fc);
    const b = columnType(model, schemas, tt, tc);
    if (a && b && (a === "text") !== (b === "text")) errors.push(`Join ${j.from} -> ${j.to}: ${a} and ${b} keys are not comparable.`);
  }
  return errors;
}

function baseTable(model: SemanticModel, metric: string, seen = new Set<string>()): string | undefined {
  const m = model.metrics.find((x) => x.name === metric);
  if (!m || seen.has(metric)) return undefined;
  seen.add(metric);
  return m.ratio ? baseTable(model, m.ratio[0], seen) : m.table;
}

/** Many-to-one path from the base table to `target`, as joins; `fanOut` names a path that would need one-to-many. */
function joinPath(model: SemanticModel, from: string, target: string): { path: Join[] } | { fanOut: string } | { none: true } {
  const queue: { table: string; path: Join[] }[] = [{ table: from, path: [] }];
  const seen = new Set([from]);
  while (queue.length) {
    const { table, path } = queue.shift()!;
    if (table === target) return { path };
    for (const j of model.joins.filter((x) => split(x.from)[0] === table)) {
      const next = split(j.to)[0];
      if (!seen.has(next)) {
        seen.add(next);
        queue.push({ table: next, path: [...path, j] });
      }
    }
  }
  const reverse = model.joins.find((j) => split(j.to)[0] === from && split(j.from)[0] === target);
  return reverse ? { fanOut: `${from} -> ${target} follows ${reverse.to} <- ${reverse.from}, one-to-many` } : { none: true };
}

function filterValueError(type: ColumnType | undefined, op: FilterOp, value: unknown, label: string): string | null {
  if (!OPS.includes(op)) return `${label}: unknown operator ${String(op)}.`;
  const values = op === "in" ? value : op === "between" ? value : [value];
  if (!Array.isArray(values) || values.length === 0 || (op === "between" && values.length !== 2)) {
    return `${label}: ${op === "between" ? "between needs two values" : op === "in" ? "in needs a list" : "needs a value"}.`;
  }
  for (const v of values) {
    if ((type === "integer" || type === "real") && (typeof v !== "number" || !Number.isFinite(v))) return `${label}: ${JSON.stringify(v)} is not a number.`;
    if (type === "date" && (typeof v !== "string" || !/^\d{4}(-\d{2}(-\d{2})?)?$/u.test(v))) return `${label}: ${JSON.stringify(v)} is not a YYYY-MM-DD date.`;
    if (type === "text" && typeof v !== "string") return `${label}: ${JSON.stringify(v)} is not text.`;
  }
  return null;
}

export interface CompiledAnalysis { sql: string; params: (string | number)[]; tables: string[] }

export function compileAnalysis(model: SemanticModel, schemas: SchemaLookup, analysis: Analysis): { errors: string[]; compiled?: CompiledAnalysis } {
  const errors: string[] = [];
  if (!Array.isArray(analysis?.metrics) || analysis.metrics.length === 0) return { errors: ["An analysis needs at least one metric."] };
  if (!Array.isArray(analysis.dimensions)) analysis.dimensions = [];
  for (const m of analysis.metrics) if (!model.metrics.some((x) => x.name === m)) errors.push(`There is no metric ${m}.`);
  for (const d of analysis.dimensions) if (!model.dimensions.some((x) => x.name === d)) errors.push(`There is no dimension ${d}.`);
  if (errors.length) return { errors };
  const bases = [...new Set(analysis.metrics.map((m) => baseTable(model, m)))];
  if (bases.length !== 1 || !bases[0]) return { errors: [`Metrics from different tables (${bases.join(", ")}) need separate analyses.`] };
  const base = bases[0];
  const alias = new Map<string, string>([[base, "t0"]]);
  const joins: string[] = [];
  const reach = (table: string, label: string) => {
    if (alias.has(table)) return;
    const r = joinPath(model, base, table);
    if ("fanOut" in r) errors.push(`${label} would fan out and count ${base} rows more than once (${r.fanOut}).`);
    else if ("none" in r) errors.push(`${label}: no declared join leads from ${base} to ${table}.`);
    else for (const j of r.path) {
      const [ft, fc] = split(j.from);
      const [tt, tc] = split(j.to);
      if (alias.has(tt)) continue;
      alias.set(tt, `t${alias.size}`);
      joins.push(`LEFT JOIN ${quoteIdent(tt)} AS ${alias.get(tt)} ON ${alias.get(ft)}.${quoteIdent(fc)} = ${alias.get(tt)}.${quoteIdent(tc)}`);
    }
  };
  const dims = analysis.dimensions.map((name) => model.dimensions.find((d) => d.name === name)!);
  const filters = analysis.filters ?? [];
  const filterDims = filters.map((f) => ({ f, d: model.dimensions.find((d) => d.name === f.dimension) }));
  for (const d of dims) reach(d.table, `Dimension ${d.name}`);
  for (const { f, d } of filterDims) {
    if (d) reach(d.table, `Filter on ${d.name}`);
    else errors.push(`Filter: there is no dimension ${f.dimension}.`);
  }
  if (errors.length) return { errors };
  const dimExpr = (d: Dimension) => {
    const c = `${alias.get(d.table)}.${quoteIdent(d.column)}`;
    return d.grain === "month" ? `substr(${c}, 1, 7)` : d.grain === "year" ? `substr(${c}, 1, 4)` : c;
  };
  const params: (string | number)[] = [];
  const cond = (expr: string, op: FilterOp, value: unknown): string => {
    const vs = (Array.isArray(value) ? value : [value]) as (string | number)[];
    params.push(...vs);
    if (op === "in") return `${expr} IN (${vs.map(() => "?").join(", ")})`;
    if (op === "between") return `${expr} BETWEEN ? AND ?`;
    return `${expr} ${op} ?`;
  };
  const where: string[] = [];
  for (const { f, d } of filterDims) {
    const type = d!.grain ? "text" : (d!.type ?? columnType(model, schemas, d!.table, d!.column));
    const e = filterValueError(type, f.op, f.value, `Filter on ${d!.name}`);
    if (e) errors.push(e);
  }
  if (errors.length) return { errors };
  const metricSql = (name: string): string => {
    const m = model.metrics.find((x) => x.name === name)!;
    if (m.ratio) return `CAST(${metricSql(m.ratio[0])} AS REAL) / NULLIF(${metricSql(m.ratio[1])}, 0)`;
    const column = m.column ? `t0.${quoteIdent(m.column)}` : "1";
    const value = m.filter ? `CASE WHEN ${cond(`t0.${quoteIdent(m.filter.column)}`, m.filter.op, m.filter.value)} THEN ${column} END` : column;
    switch (m.agg) {
      case "count": return m.column || m.filter ? `COUNT(${value})` : "COUNT(*)";
      case "count_distinct": return `COUNT(DISTINCT ${value})`;
      default: return `${m.agg!.toUpperCase()}(${value})`;
    }
  };
  const select = [...dims.map((d) => `${dimExpr(d)} AS ${quoteIdent(d.name)}`), ...analysis.metrics.map((m) => `${metricSql(m)} AS ${quoteIdent(m)}`)];
  for (const { f, d } of filterDims) where.push(cond(dimExpr(d!), f.op, f.value));
  const sortBy = analysis.sort?.by;
  if (sortBy && !analysis.metrics.includes(sortBy) && !analysis.dimensions.includes(sortBy)) return { errors: [`Sort: ${sortBy} is not a metric or dimension of this analysis.`] };
  const limit = analysis.limit === undefined ? undefined : Math.trunc(Number(analysis.limit));
  if (limit !== undefined && !(limit > 0 && limit <= 100_000)) return { errors: ["limit must be between 1 and 100000."] };
  const sql = [
    `SELECT ${select.join(", ")}`,
    `FROM ${quoteIdent(base)} AS t0`,
    ...joins,
    ...(where.length ? [`WHERE ${where.join(" AND ")}`] : []),
    ...(dims.length ? [`GROUP BY ${dims.map(dimExpr).join(", ")}`] : []),
    `ORDER BY ${sortBy ? `${quoteIdent(sortBy)} ${analysis.sort?.direction === "desc" ? "DESC" : "ASC"}` : dims.length ? dims.map((_, i) => String(i + 1)).join(", ") : "1"}`,
    ...(limit ? [`LIMIT ${limit}`] : []),
  ].join("\n");
  return { errors: [], compiled: { sql, params, tables: [...alias.keys()] } };
}
