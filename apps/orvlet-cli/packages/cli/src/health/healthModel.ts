// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Health timeline model (specs/health-record-timeline.md): entries with provenance, cross-source
// merging, corrections replayed beside the original, and the grant-scoped chat context. Pure.

export const HEALTH_CATEGORIES = [
  "vital", "lab", "activity", "condition", "medication", "immunization", "allergy", "procedure", "encounter", "other",
] as const;
export type HealthCategory = (typeof HEALTH_CATEGORIES)[number];
export type HealthSourceKind = "apple-health" | "fhir" | "ccda";

export interface HealthCode {
  system: string;
  code: string;
  display: string;
}

export interface HealthEntry {
  id: string;
  sourceId: string;
  locator: string;
  category: HealthCategory;
  code: HealthCode;
  value: number | null;
  valueText: string | null;
  unit: string | null;
  /** ISO 8601 date-time with offset, or `YYYY-MM-DD` when the source has only a date. */
  effective: string;
  end?: string;
  status?: string;
  /** Recording device or app named by the source (Apple Health `sourceName`). */
  device?: string;
}

export interface HealthSource {
  id: string;
  kind: HealthSourceKind;
  fileName: string;
  path: string;
  sha256: string;
  bytes: number;
  importedAt: string;
  entryCount: number;
  skipped: Record<string, number>;
}

export type CorrectionField = "value" | "unit" | "effective" | "display";
export interface CorrectionRecord {
  kind: "correct" | "revert" | "exclude" | "include";
  field?: CorrectionField;
  from?: string | null;
  to?: string;
  reason?: string;
  at: string;
}

export interface HealthGrant {
  taskId: string;
  categories: HealthCategory[];
  grantedAt: string;
  revokedAt: string | null;
}

export interface HealthStore {
  format: "orvlet.health-workspace";
  version: 1;
  sources: HealthSource[];
  entries: HealthEntry[];
  /** Keyed by the item's primary entry id. */
  corrections: Record<string, CorrectionRecord[]>;
  grants: HealthGrant[];
  accessLog: { taskId: string; at: string; items: number; purpose: "context" | "ask" }[];
}

export const emptyHealthStore = (): HealthStore => ({
  format: "orvlet.health-workspace",
  version: 1,
  sources: [],
  entries: [],
  corrections: {},
  grants: [],
  accessLog: [],
});

const UNIT_ALIASES: Record<string, string> = {
  "count/min": "/min", "/min": "/min", "beats/minute": "/min", "{beats}/min": "/min", bpm: "/min",
  "breaths/min": "/min", "{breaths}/min": "/min",
  kg: "kg", lb: "lb", "[lb_av]": "lb", lbs: "lb", g: "g",
  cm: "cm", m: "m", in: "in", "[in_i]": "in", ft: "ft", "[ft_i]": "ft",
  mmhg: "mm[Hg]", "mm[hg]": "mm[Hg]",
  degc: "Cel", cel: "Cel", "°c": "Cel", degf: "[degF]", "[degf]": "[degF]", "°f": "[degF]",
  "%": "%", count: "{count}", "{count}": "{count}", "{steps}": "{count}", steps: "{count}",
};

export function normalizeUnit(unit: string | null): string | null {
  if (!unit) return null;
  return UNIT_ALIASES[unit.trim().toLowerCase()] ?? unit.trim();
}

/** Value and unit in the comparison base (cm, kg, Cel); the stored entry keeps the original. */
export function comparable(value: number | null, unit: string | null): { value: number | null; unit: string | null } {
  const u = normalizeUnit(unit);
  if (value === null) return { value, unit: u };
  switch (u) {
    case "in": return { value: value * 2.54, unit: "cm" };
    case "ft": return { value: value * 30.48, unit: "cm" };
    case "m": return { value: value * 100, unit: "cm" };
    case "lb": return { value: value * 0.45359237, unit: "kg" };
    case "g": return { value: value / 1000, unit: "kg" };
    case "[degF]": return { value: ((value - 32) * 5) / 9, unit: "Cel" };
    default: return { value, unit: u };
  }
}

export function codeKey(code: HealthCode): string {
  if (code.code && code.system) return `${code.system.toLowerCase()}|${code.code}`;
  return `display|${code.display.trim().toLowerCase()}`;
}

const datePart = (effective: string): string => effective.slice(0, 10);
const hasTime = (effective: string): boolean => effective.length > 10;

/** Rule 3: same category, code, normalised value and time (minute, or date when one is date-only). */
export function sameRecord(a: HealthEntry, b: HealthEntry): boolean {
  if (a.category !== b.category || codeKey(a.code) !== codeKey(b.code)) return false;
  const ca = comparable(a.value, a.unit);
  const cb = comparable(b.value, b.unit);
  if (ca.unit !== cb.unit) return false;
  if (ca.value !== null || cb.value !== null) {
    if (ca.value === null || cb.value === null) return false;
    const scale = Math.max(Math.abs(ca.value), Math.abs(cb.value), 1e-9);
    if (Math.abs(ca.value - cb.value) / scale > 0.001) return false;
  } else if ((a.valueText ?? "").trim().toLowerCase() !== (b.valueText ?? "").trim().toLowerCase()) {
    return false;
  }
  if (hasTime(a.effective) && hasTime(b.effective)) {
    return Math.floor(Date.parse(a.effective) / 60_000) === Math.floor(Date.parse(b.effective) / 60_000);
  }
  return datePart(a.effective) === datePart(b.effective);
}

export interface TimelineItem {
  id: string;
  category: HealthCategory;
  display: string;
  code: HealthCode;
  value: number | null;
  valueText: string | null;
  unit: string | null;
  effective: string;
  status?: string;
  corrected: CorrectionField[];
  excluded: { reason: string } | null;
  provenance: { entryId: string; sourceId: string; fileName: string; locator: string }[];
}

/** Groups entries into items: an entry joins the first item it matches that has no entry of its source. */
export function groupEntries(entries: readonly HealthEntry[]): HealthEntry[][] {
  const groups: HealthEntry[][] = [];
  const index = new Map<string, HealthEntry[][]>();
  for (const entry of entries) {
    const key = `${entry.category}|${codeKey(entry.code)}|${datePart(entry.effective)}`;
    const candidates = index.get(key) ?? [];
    const match = candidates.find((g) => !g.some((e) => e.sourceId === entry.sourceId) && sameRecord(g[0]!, entry));
    if (match) {
      match.push(entry);
      continue;
    }
    const group = [entry];
    groups.push(group);
    candidates.push(group);
    index.set(key, candidates);
  }
  return groups;
}

export function buildTimeline(store: HealthStore, options: { includeExcluded?: boolean } = {}): TimelineItem[] {
  const files = new Map(store.sources.map((s) => [s.id, s.fileName]));
  const items: TimelineItem[] = [];
  for (const group of groupEntries(store.entries)) {
    const primary = group[0]!;
    const item: TimelineItem = {
      id: primary.id,
      category: primary.category,
      display: primary.code.display,
      code: primary.code,
      value: primary.value,
      valueText: primary.valueText,
      unit: primary.unit,
      effective: primary.effective,
      ...(primary.status ? { status: primary.status } : {}),
      corrected: [],
      excluded: null,
      provenance: group.map((e) => ({ entryId: e.id, sourceId: e.sourceId, fileName: files.get(e.sourceId) ?? "?", locator: e.locator })),
    };
    applyCorrections(item, store.corrections[primary.id] ?? []);
    if (item.excluded && !options.includeExcluded) continue;
    items.push(item);
  }
  return items.sort((a, b) => (a.effective < b.effective ? -1 : a.effective > b.effective ? 1 : 0));
}

function applyCorrections(item: TimelineItem, history: readonly CorrectionRecord[]): void {
  const original = { value: item.value, valueText: item.valueText, unit: item.unit, effective: item.effective, display: item.display };
  const corrected = new Set<CorrectionField>();
  for (const record of history) {
    if (record.kind === "exclude") item.excluded = { reason: record.reason ?? "" };
    else if (record.kind === "include") item.excluded = null;
    else if (record.kind === "revert" && record.field) {
      corrected.delete(record.field);
      if (record.field === "value") Object.assign(item, { value: original.value, valueText: original.valueText });
      else item[record.field] = original[record.field] as never;
    } else if (record.kind === "correct" && record.field && record.to !== undefined) {
      corrected.add(record.field);
      if (record.field === "value") {
        const n = Number(record.to);
        if (record.to.trim() !== "" && Number.isFinite(n)) Object.assign(item, { value: n, valueText: null });
        else Object.assign(item, { value: null, valueText: record.to });
      } else item[record.field] = record.to as never;
    }
  }
  item.corrected = [...corrected];
}

export function currentFieldValue(item: TimelineItem, field: CorrectionField): string | null {
  if (field === "value") return item.value !== null ? String(item.value) : item.valueText;
  return item[field] ?? null;
}

export function formatItem(item: TimelineItem): string {
  const value = item.value !== null ? `${item.value}${item.unit ? ` ${item.unit}` : ""}` : (item.valueText ?? "");
  const marks = [item.corrected.length ? `corrected: ${item.corrected.join(", ")}` : "", item.excluded ? "excluded" : ""].filter(Boolean);
  const sources = item.provenance.map((p) => `${p.fileName}#${p.locator}`).join("; ");
  return `[${item.id}] ${item.effective} ${item.category} ${item.display}${value ? `: ${value}` : ""}${item.status ? ` (${item.status})` : ""}${marks.length ? ` {${marks.join("; ")}}` : ""} <- ${sources}`;
}

export function activeGrant(store: HealthStore, taskId: string): HealthGrant | undefined {
  return store.grants.find((g) => g.taskId === taskId && g.revokedAt === null);
}

/** The granted part of the timeline for one chat; `undefined` when the chat has no active grant. */
export function grantedItems(store: HealthStore, taskId: string): TimelineItem[] | undefined {
  const grant = activeGrant(store, taskId);
  if (!grant) return undefined;
  const allowed = new Set(grant.categories);
  return buildTimeline(store).filter((item) => allowed.size === 0 || allowed.has(item.category));
}
