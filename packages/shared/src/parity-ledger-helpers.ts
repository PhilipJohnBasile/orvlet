// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure domain replay, status counting, comparator coverage, and task-prompt helpers for
 * Project Parity Ledger (specs/project-parity-ledger.md). Zero Node.js imports.
 */
import type {
  ParityComparatorBarStats,
  ParityComparatorMapping,
  ParityComparatorProduct,
  ParityCounts,
  ParityDisplayStatus,
  ParityIndexedRow,
  ParityLedgerMeta,
  ParityLedgerWorkspaceRef,
  ParityRow,
  ParityRowHistoryEvent,
  ParityStatus,
  ParityVersion,
} from "./parity-ledger-types.js";

const OWNER_RE =
  /owner[- ]gated|owner step|owner-run|owner's|by the owner|owner (?:decision|approval|action|grant|sign|credential)|needs the owner|\bRUN\.md\b/i;

export function canonicalParityApp(
  app: string,
  meta?: Pick<ParityLedgerMeta, "appAliases">,
): string {
  const trimmed = String(app ?? "").trim();
  const alias = meta?.appAliases?.[trimmed];
  return alias ? alias : trimmed;
}

export function displayParityApp(
  app: string,
  meta?: Pick<ParityLedgerMeta, "appAliases" | "appDisplayNames">,
): string {
  const canonical = canonicalParityApp(app, meta);
  return meta?.appDisplayNames?.[canonical] || canonical;
}

export function getMappingRowIndices(
  mapping: Pick<ParityComparatorMapping, "rowIndices" | "ledgerRow">,
): number[] {
  if (Array.isArray(mapping.rowIndices)) {
    return mapping.rowIndices.filter((idx): idx is number => Number.isInteger(idx) && idx >= 0);
  }
  if (typeof mapping.ledgerRow === "number" && Number.isInteger(mapping.ledgerRow) && mapping.ledgerRow >= 0) {
    return [mapping.ledgerRow];
  }
  return [];
}

/**
 * Shared comparator mappings are never assessed independently: their status is derived
 * strictly from the linked ledger rows (Missing > Partial > Blocked on owner > Have > Out of scope).
 */
export function deriveComparatorMappingStatus(
  rows: readonly Pick<ParityRow, "status">[],
  mapping: Pick<ParityComparatorMapping, "rowIndices" | "ledgerRow">,
): ParityDisplayStatus {
  const indices = getMappingRowIndices(mapping);
  const linked = indices
    .map((idx) => rows[idx])
    .filter((row): row is Pick<ParityRow, "status"> => Boolean(row))
    .map((row) => normalizeParityStatus(row.status));
  if (linked.length === 0) return "Needs review";
  const inScope = linked.filter((st) => st !== "Out of scope");
  if (inScope.length === 0) return "Out of scope";
  if (inScope.every((st) => st === "Have")) return "Have";
  if (inScope.some((st) => st === "Missing")) return "Missing";
  if (inScope.some((st) => st === "Partial")) return "Partial";
  return "Blocked on owner";
}

export function resolveParityWorkspaceKey(
  workspace: Pick<ParityLedgerWorkspaceRef, "workspacePath" | "workspaceIdentity">,
): string {
  const identity = workspace.workspaceIdentity?.trim();
  return identity && identity.length > 0 ? identity : workspace.workspacePath;
}

export function normalizeParityStatus(status: string | undefined): ParityStatus {
  const s = String(status ?? "").trim();
  if (s === "Have" || s === "Partial" || s === "Missing" || s === "Blocked on owner" || s === "Out of scope") {
    return s;
  }
  if (s === "N/A" || s.toLowerCase() === "out of scope") return "Out of scope";
  return "Partial";
}

export function isParityRowOpen(row: Pick<ParityRow, "status">): boolean {
  const st = normalizeParityStatus(row.status);
  return st !== "Have" && st !== "Out of scope";
}

export function isParityRowOwnerGated(row: Pick<ParityRow, "status" | "notes">): boolean {
  const st = normalizeParityStatus(row.status);
  return st === "Blocked on owner" || (st === "Partial" && OWNER_RE.test(String(row.notes ?? "")));
}

export function isParityRowBuildable(row: Pick<ParityRow, "status" | "notes">): boolean {
  return isParityRowOpen(row) && !isParityRowOwnerGated(row);
}

export function extractRemainingGate(row: Pick<ParityRow, "status" | "notes" | "ownerPrerequisite">): string {
  if (normalizeParityStatus(row.status) === "Blocked on owner" && row.ownerPrerequisite?.trim()) {
    return row.ownerPrerequisite.trim();
  }
  const notes = String(row.notes ?? "");
  const match =
    notes.match(/(?:^|[.;]\s+|\n)Remaining(?: for Have)?:\s*([\s\S]*)/i) ??
    notes.match(/^Remaining(?: for Have)?:\s*([\s\S]*)/i);
  return (match ? match[1]! : notes).replace(/\s+/g, " ").trim();
}

export function replayParityRowsAt(
  baseRows: readonly ParityRow[],
  versions: readonly ParityVersion[],
  versionIndex: number,
): ParityIndexedRow[] {
  const clamped = Math.max(0, Math.min(versionIndex, Math.max(0, versions.length - 1)));
  const firstId = versions[0]?.id ?? "v1";
  const out: ParityIndexedRow[] = baseRows.map((row, idx) => ({
    ...row,
    ledgerIndex: idx,
    changedIn: firstId,
  }));
  for (let k = 1; k <= clamped; k++) {
    const v = versions[k];
    if (!v) continue;
    for (const added of v.added ?? []) {
      out.push({
        ...added,
        ledgerIndex: out.length,
        changedIn: v.id,
      });
    }
    for (const change of v.changes ?? []) {
      const target = out[change.i];
      if (!target) continue;
      const { i: _idx, ...patch } = change;
      Object.assign(target, patch, { changedIn: v.id });
    }
  }
  return out;
}

export function computeParityCounts(rows: readonly Pick<ParityRow, "status">[]): ParityCounts {
  const counts: ParityCounts = {
    total: rows.length,
    Have: 0,
    Partial: 0,
    Missing: 0,
    "Blocked on owner": 0,
    "Out of scope": 0,
  };
  for (const row of rows) {
    counts[normalizeParityStatus(row.status)] += 1;
  }
  return counts;
}

export function computeRowVersionHistory(
  baseRows: readonly ParityRow[],
  versions: readonly ParityVersion[],
  rowId: number,
): ParityRowHistoryEvent[] {
  const events: ParityRowHistoryEvent[] = [];
  let curStatus: ParityStatus | null = null;
  let curFeature = "";
  let curWhat = "";
  if (rowId < baseRows.length && baseRows[rowId]) {
    const r = baseRows[rowId]!;
    curStatus = normalizeParityStatus(r.status);
    curFeature = r.feature;
    curWhat = r.what;
    events.push({
      versionIndex: 0,
      versionId: versions[0]?.id ?? "v1",
      date: versions[0]?.date ?? "",
      kind: "Added",
      status: curStatus,
    });
  }
  let cursor = baseRows.length;
  for (let k = 1; k < versions.length; k++) {
    const v = versions[k];
    if (!v) continue;
    const added = v.added ?? [];
    if (rowId >= cursor && rowId < cursor + added.length) {
      const item = added[rowId - cursor]!;
      curStatus = normalizeParityStatus(item.status);
      curFeature = item.feature;
      curWhat = item.what;
      events.push({
        versionIndex: k,
        versionId: v.id,
        date: v.date,
        kind: "Added",
        status: curStatus,
      });
    }
    cursor += added.length;
    for (const c of v.changes ?? []) {
      if (c.i !== rowId) continue;
      const prevStatus = curStatus;
      const nextStatus = normalizeParityStatus(c.status);
      const reqChanged = Boolean(
        c.requirementRevision ||
          (c.feature !== undefined && c.feature !== curFeature) ||
          (c.what !== undefined && c.what !== curWhat),
      );
      curStatus = nextStatus;
      if (c.feature !== undefined) curFeature = c.feature;
      if (c.what !== undefined) curWhat = c.what;
      const kind: ParityRowHistoryEvent["kind"] =
        prevStatus && prevStatus !== nextStatus ? "Status" : reqChanged ? "Revision" : "Evidence";
      events.push({
        versionIndex: k,
        versionId: v.id,
        date: v.date,
        kind,
        ...(prevStatus ? { prevStatus } : {}),
        status: nextStatus,
      });
    }
  }
  return events.reverse();
}

export function buildComparatorCoverage(
  rows: readonly ParityIndexedRow[],
  comparators: readonly ParityComparatorProduct[],
  mappings: readonly ParityComparatorMapping[],
  includeLatestComparators: boolean,
  meta?: Pick<ParityLedgerMeta, "appAliases" | "appDisplayNames">,
): ParityComparatorBarStats[] {
  const map = new Map<string, ParityComparatorBarStats>();
  const ensure = (rawApp: string): ParityComparatorBarStats => {
    const app = canonicalParityApp(rawApp, meta);
    let entry = map.get(app);
    if (!entry) {
      entry = {
        app,
        displayName: displayParityApp(app, meta),
        Have: 0,
        Partial: 0,
        Missing: 0,
        blocked: 0,
        oos: 0,
        review: 0,
        direct: 0,
        shared: 0,
        total: 0,
      };
      map.set(app, entry);
    }
    return entry;
  };
  if (includeLatestComparators) {
    for (const p of comparators) ensure(p.name);
  }
  const ownFeatureKeys = new Set<string>();
  for (const r of rows) {
    const app = canonicalParityApp(r.app, meta);
    const entry = ensure(app);
    const st = normalizeParityStatus(r.status);
    if (st === "Have") entry.Have++;
    else if (st === "Partial") entry.Partial++;
    else if (st === "Missing") entry.Missing++;
    else if (st === "Blocked on owner") entry.blocked++;
    else entry.oos++;
    entry.direct++;
    entry.total++;
    ownFeatureKeys.add(`${app}\0${r.feature.trim().toLowerCase()}`);
  }
  if (includeLatestComparators) {
    for (const m of mappings) {
      const app = canonicalParityApp(m.app, meta);
      if (ownFeatureKeys.has(`${app}\0${m.feature.trim().toLowerCase()}`)) continue;
      const entry = ensure(app);
      const st = deriveComparatorMappingStatus(rows, m);
      if (st === "Needs review") entry.review++;
      else if (st === "Have") entry.Have++;
      else if (st === "Partial") entry.Partial++;
      else if (st === "Missing") entry.Missing++;
      else if (st === "Blocked on owner") entry.blocked++;
      else entry.oos++;
      entry.shared++;
      entry.total++;
    }
  }
  return [...map.values()].sort((a, b) => (a.displayName ?? a.app).localeCompare(b.displayName ?? b.app));
}

export function buildParityTaskPrompt(
  meta: Pick<ParityLedgerMeta, "projectName" | "appAliases" | "appDisplayNames">,
  row: ParityIndexedRow,
  versionId: string,
): string {
  const remaining = extractRemainingGate(row);
  const lines = [
    `Implement and verify Parity Ledger row #${row.ledgerIndex} (${meta.projectName}, ${versionId}):`,
    `App / Stream: ${displayParityApp(row.app, meta)}`,
    `Feature: ${row.feature}`,
    `Current Status: ${normalizeParityStatus(row.status)}${row.size ? ` (Size: ${row.size})` : ""}`,
    `Acceptance Criterion: ${row.what}`,
  ];
  if (row.evidence?.trim()) lines.push(`Recorded Evidence: ${row.evidence.trim()}`);
  if (remaining) lines.push(`Remaining Gate: ${remaining}`);
  lines.push("Update tests, verify behavior end-to-end, and report concrete verification evidence.");
  return lines.join("\n");
}
