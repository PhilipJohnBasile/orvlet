// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// XBRL company facts and reusable financial models (specs/filing-cited-research.md). Pure: every
// output value names the fact ids it was computed from; a missing input is null, never estimated.
import { DomainError } from "../domain-workspace/store.js";

export interface Fact {
  id: string;
  taxonomy: string;
  concept: string;
  unit: string;
  value: number;
  start: string | null;
  end: string;
  fy: number | null;
  fp: string | null;
  form: string;
  filed: string;
  accession: string;
}

export interface FinancialMetric {
  id: string;
  label?: string;
  /** `us-gaap:Revenues` or `Revenues` (us-gaap); the first concept with a value wins per period. */
  concepts?: string[];
  unit?: string;
  /** Arithmetic over other metric ids: `grossProfit / revenue`. */
  formula?: string;
}

export interface FinancialModelDefinition {
  name: string;
  description?: string;
  metrics: FinancialMetric[];
}

export const factId = (f: Omit<Fact, "id">): string =>
  `${f.taxonomy}:${f.concept}[${f.unit}]@${f.accession}:${f.start ?? ""}..${f.end}`;

type Json = Record<string, unknown>;

export function flattenFacts(companyFacts: unknown): { cik: string; name: string; facts: Fact[] } {
  const root = companyFacts as Json | null;
  const groups = root && typeof root.facts === "object" ? (root.facts as Record<string, Record<string, Json>>) : null;
  if (!root || !groups) throw new DomainError("invalid_input", "This is not an EDGAR company facts file (no facts).");
  const facts: Fact[] = [];
  for (const [taxonomy, concepts] of Object.entries(groups)) {
    for (const [concept, body] of Object.entries(concepts)) {
      for (const [unit, values] of Object.entries((body.units ?? {}) as Record<string, Json[]>)) {
        for (const v of values) {
          if (typeof v.val !== "number" || typeof v.end !== "string" || typeof v.accn !== "string") continue;
          const fact = {
            taxonomy, concept, unit, value: v.val, start: typeof v.start === "string" ? v.start : null, end: v.end,
            fy: typeof v.fy === "number" ? v.fy : null, fp: typeof v.fp === "string" ? v.fp : null,
            form: String(v.form ?? ""), filed: String(v.filed ?? ""), accession: v.accn,
          };
          facts.push({ ...fact, id: factId(fact) });
        }
      }
    }
  }
  return { cik: String(root.cik ?? ""), name: String(root.entityName ?? ""), facts };
}

const days = (start: string, end: string) => (Date.parse(end) - Date.parse(start)) / 86_400_000;

/** Annual 10-K values of one concept and unit: per period end, the fact of the earliest-filed 10-K. */
export function annualFacts(facts: readonly Fact[], concept: string, unit: string): Map<string, Fact> {
  const [taxonomy, name] = concept.includes(":") ? concept.split(":", 2) as [string, string] : ["us-gaap", concept];
  const byEnd = new Map<string, Fact>();
  for (const f of facts) {
    if (f.taxonomy !== taxonomy || f.concept !== name || f.unit !== unit || f.form !== "10-K" || f.fp !== "FY") continue;
    if (f.start && (days(f.start, f.end) < 350 || days(f.start, f.end) > 380)) continue;
    const current = byEnd.get(f.end);
    if (!current || f.filed < current.filed) byEnd.set(f.end, f);
  }
  return byEnd;
}

export interface MetricValue {
  value: number | null;
  factIds: string[];
  missing: string[];
}
export interface ModelRow {
  end: string;
  values: Record<string, MetricValue>;
}

export function validateModel(definition: unknown): FinancialModelDefinition {
  const d = definition as FinancialModelDefinition | null;
  if (!d || typeof d.name !== "string" || !Array.isArray(d.metrics) || d.metrics.length === 0) {
    throw new DomainError("invalid_input", "A financial model needs a name and at least one metric.");
  }
  const ids = new Set<string>();
  for (const m of d.metrics) {
    if (!m || typeof m.id !== "string" || !/^[A-Za-z][A-Za-z0-9_]*$/u.test(m.id)) throw new DomainError("invalid_input", "Each metric needs an id (letters, digits, underscore).");
    if (!!m.formula === !!m.concepts?.length) throw new DomainError("invalid_input", `Metric ${m.id} needs either concepts or a formula.`);
    if (m.formula) {
      for (const ref of m.formula.match(/[A-Za-z_][A-Za-z0-9_]*/gu) ?? []) {
        if (!ids.has(ref)) throw new DomainError("invalid_input", `Metric ${m.id} uses ${ref}, which is not defined before it.`);
      }
      evaluate(m.formula, () => 1);
    }
    ids.add(m.id);
  }
  return d;
}

/** Recursive-descent arithmetic over identifiers; null propagates; division by zero is null. */
export function evaluate(formula: string, lookup: (id: string) => number | null): number | null {
  const tokens = formula.match(/\s*([A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?|[-+*/()])/gu)?.map((t) => t.trim()) ?? [];
  if (tokens.join("") !== formula.replace(/\s+/gu, "")) throw new DomainError("invalid_input", `The formula "${formula}" has characters other than names, numbers and + - * / ( ).`);
  let i = 0;
  const peek = () => tokens[i];
  const primary = (): number | null => {
    const t = tokens[i++];
    if (t === undefined) throw new DomainError("invalid_input", `The formula "${formula}" ends early.`);
    if (t === "(") {
      const v = sum();
      if (tokens[i++] !== ")") throw new DomainError("invalid_input", `The formula "${formula}" misses ")".`);
      return v;
    }
    if (t === "-") {
      const v = primary();
      return v === null ? null : -v;
    }
    if (/^\d/u.test(t)) return Number(t);
    if (/^[A-Za-z_]/u.test(t)) return lookup(t);
    throw new DomainError("invalid_input", `Unexpected "${t}" in "${formula}".`);
  };
  const product = (): number | null => {
    let v = primary();
    while (peek() === "*" || peek() === "/") {
      const op = tokens[i++];
      const r = primary();
      v = v === null || r === null ? null : op === "*" ? v * r : r === 0 ? null : v / r;
    }
    return v;
  };
  const sum = (): number | null => {
    let v = product();
    while (peek() === "+" || peek() === "-") {
      const op = tokens[i++];
      const r = product();
      v = v === null || r === null ? null : op === "+" ? v + r : v - r;
    }
    return v;
  };
  const result = sum();
  if (i !== tokens.length) throw new DomainError("invalid_input", `Unexpected "${tokens[i]}" in "${formula}".`);
  return result;
}

export function runModel(definition: FinancialModelDefinition, facts: readonly Fact[], years: number): ModelRow[] {
  const series = new Map<string, Map<string, Fact>[]>();
  const ends = new Set<string>();
  for (const m of definition.metrics) {
    if (!m.concepts) continue;
    const maps = m.concepts.map((c) => annualFacts(facts, c, m.unit ?? "USD"));
    series.set(m.id, maps);
    for (const map of maps) for (const end of map.keys()) ends.add(end);
  }
  const selected = [...ends].sort().reverse().slice(0, years).reverse();
  return selected.map((end) => {
    const values: Record<string, MetricValue> = {};
    for (const m of definition.metrics) {
      if (m.concepts) {
        const fact = series.get(m.id)!.map((map) => map.get(end)).find((f) => !!f);
        values[m.id] = fact ? { value: fact.value, factIds: [fact.id], missing: [] } : { value: null, factIds: [], missing: m.concepts };
      } else {
        const used = new Set<string>();
        const missing = new Set<string>();
        const value = evaluate(m.formula!, (ref) => {
          const v = values[ref];
          v?.factIds.forEach((id) => used.add(id));
          if (!v || v.value === null) {
            missing.add(ref);
            return null;
          }
          return v.value;
        });
        values[m.id] = { value, factIds: [...used], missing: [...missing] };
      }
    }
    return { end, values };
  });
}
