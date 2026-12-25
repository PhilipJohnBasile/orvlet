// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure presentation helpers for Project Parity Ledger UI (specs/project-parity-ledger.md).
 * Strictly Clean Pro semantic tokens and tabular-nums formatting.
 */
import {
  canonicalParityApp,
  deriveComparatorMappingStatus,
  displayParityApp,
  getMappingRowIndices,
  normalizeParityStatus,
  replayParityRowsAt,
  type ParityComparatorBarStats,
  type ParityComparatorMapping,
  type ParityComparatorProduct,
  type ParityDisplayStatus,
  type ParityIndexedRow,
  type ParityLedgerMeta,
  type ParitySourceAuditRecord,
  type ParitySourceAuditSnapshot,
  type ParityStatus,
  type ParityVersion,
} from "@orvlet/shared/parity-ledger";

export interface ParityDisplayEntry {
  key: string;
  app: string;
  displayApp: string;
  g: string;
  feature: string;
  what: string;
  status: ParityDisplayStatus;
  evidence: string;
  notes?: string;
  size?: string;
  ownerPrerequisite?: string;
  ledgerIndex: number | null;
  changedIn: string;
  comparison: boolean;
  linkedRow: number | null;
  linkedRows: number[];
  searchBlob: string;
}

export interface ParityVersionDiffSummary {
  added: Array<{ ledgerIndex: number; app: string; feature: string; status: ParityStatus }>;
  statusMoves: Array<{ ledgerIndex: number; app: string; feature: string; fromStatus: ParityStatus; toStatus: ParityStatus }>;
  revisions: Array<{ ledgerIndex: number; app: string; feature: string; status: ParityStatus }>;
  evidenceUpdates: Array<{ ledgerIndex: number; app: string; feature: string; status: ParityStatus }>;
}

export function statusPillClass(status: string): string {
  const s = status === "Needs review" ? "Needs review" : normalizeParityStatus(status);
  switch (s) {
    case "Have":
      return "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300";
    case "Partial":
      return "border-blue-500/35 bg-blue-500/12 text-blue-700 dark:text-blue-300";
    case "Missing":
      return "border-red-500/35 bg-red-500/12 text-red-700 dark:text-red-300";
    case "Blocked on owner":
      return "border-amber-500/35 bg-amber-500/12 text-amber-800 dark:text-amber-300";
    case "Out of scope":
      return "border-border bg-muted text-foreground-subtle";
    default:
      return "border-border-strong bg-muted text-foreground-subtle";
  }
}

export function statusBarFillClass(status: "Have" | "Partial" | "Missing" | "blocked" | "oos" | "review"): string {
  switch (status) {
    case "Have":
      return "bg-emerald-600 dark:bg-emerald-500";
    case "Partial":
      return "bg-blue-600 dark:bg-blue-500";
    case "Missing":
      return "bg-red-600 dark:bg-red-500";
    case "blocked":
      return "bg-amber-600 dark:bg-amber-500";
    case "oos":
      return "bg-slate-500 dark:bg-slate-400";
    case "review":
      return "bg-[repeating-linear-gradient(-45deg,rgba(100,116,139,0.75),rgba(100,116,139,0.75)_3px,transparent_3px,transparent_5px)] ring-1 ring-inset ring-slate-500/60";
  }
}

export function formatShortDate(iso: string | undefined): string {
  if (!iso) return "";
  const match = /^\d{4}-\d{2}-\d{2}/.exec(iso.trim());
  return match ? match[0] : iso.trim();
}

export function formatComparatorCountLabel(stat: ParityComparatorBarStats): string {
  const open = stat.Partial + stat.Missing + stat.blocked;
  const parts: string[] = [];
  if (stat.direct > 0 && stat.shared > 0) parts.push(`${stat.total} (${stat.direct}d · ${stat.shared}s)`);
  else if (stat.direct > 0) parts.push(`${stat.direct} direct`);
  else parts.push(`${stat.shared} shared`);
  if (open > 0) parts.push(`${open} open`);
  else if (stat.Have === stat.total && stat.total > 0) parts.push("all Have");
  else if (stat.Have > 0) parts.push(`${stat.Have} Have`);
  if (open === 0 && stat.oos > 0) parts.push(`${stat.oos} out of scope`);
  if (stat.review > 0) parts.push(`${stat.review} review`);
  return parts.join(" · ");
}

export function buildDisplayEntries(
  rows: readonly ParityIndexedRow[],
  comparators: readonly ParityComparatorProduct[],
  mappings: readonly ParityComparatorMapping[],
  includeMappings: boolean,
  meta?: Pick<ParityLedgerMeta, "appAliases" | "appDisplayNames" | "groups">,
): ParityDisplayEntry[] {
  const ownFeatureKeys = new Set<string>();
  const appGroup = new Map<string, string>();
  const invType = new Map<string, string>();
  for (const p of comparators) {
    const canon = canonicalParityApp(p.name, meta);
    if (p.type) invType.set(canon, p.type.toLowerCase());
    if (p.group && !appGroup.has(canon)) appGroup.set(canon, p.group);
  }
  const entries: ParityDisplayEntry[] = rows.map((row) => {
    const app = canonicalParityApp(row.app, meta);
    const displayApp = displayParityApp(app, meta);
    ownFeatureKeys.add(`${app}\0${row.feature.trim().toLowerCase()}`);
    if (!appGroup.has(app)) appGroup.set(app, row.g);
    const status = normalizeParityStatus(row.status);
    return {
      key: `row-${row.ledgerIndex}`,
      app,
      displayApp,
      g: row.g,
      feature: row.feature,
      what: row.what,
      status,
      evidence: row.evidence,
      ...(row.notes ? { notes: row.notes } : {}),
      ...(row.size ? { size: row.size } : {}),
      ...(row.ownerPrerequisite ? { ownerPrerequisite: row.ownerPrerequisite } : {}),
      ledgerIndex: row.ledgerIndex,
      changedIn: row.changedIn,
      comparison: false,
      linkedRow: row.ledgerIndex,
      linkedRows: [row.ledgerIndex],
      searchBlob: `#${row.ledgerIndex} ${row.ledgerIndex} ${app} ${displayApp} ${row.feature} ${row.what} ${row.evidence} ${row.notes ?? ""} ${row.ownerPrerequisite ?? ""}`.toLowerCase(),
    };
  });

  if (includeMappings) {
    const fallbackGroup = Object.keys(meta?.groups ?? {})[0] ?? "core";
    mappings.forEach((mapping, idx) => {
      const app = canonicalParityApp(mapping.app, meta);
      if (ownFeatureKeys.has(`${app}\0${mapping.feature.trim().toLowerCase()}`)) {
        return;
      }
      const displayApp = displayParityApp(app, meta);
      const indices = getMappingRowIndices(mapping).filter((rowId) => Boolean(rows[rowId]));
      const status = deriveComparatorMappingStatus(rows, mapping);
      const firstLinked = indices.length > 0 ? rows[indices[0]!] : undefined;
      const evidence =
        indices.length > 0
          ? indices
              .map((rowId) => `Ledger row #${rowId} (${normalizeParityStatus(rows[rowId]!.status)}): ${rows[rowId]!.feature}`)
              .join("; ")
          : mapping.notes || mapping.assessment || "Unlinked shared comparator mapping awaiting scope review.";
      const notesParts = [
        mapping.assessment?.trim(),
        mapping.proposal?.trim() ? `Proposal: ${mapping.proposal.trim()}` : "",
        mapping.source?.trim() ? `Source: ${mapping.source.trim()}` : "",
        mapping.notes?.trim(),
      ].filter(Boolean);
      const inferredGroup =
        mapping.g ||
        appGroup.get(app) ||
        ((invType.get(app) || "").match(/engine|runtime|library|backend/)
          ? meta?.groups?.group4
            ? "group4"
            : fallbackGroup
          : meta?.groups?.group5
            ? "group5"
            : fallbackGroup);
      const what = mapping.what?.trim() || "Shared comparison: status derived from the linked ledger rows";
      entries.push({
        key: `map-${idx}-${app}`,
        app,
        displayApp,
        g: inferredGroup,
        feature: mapping.feature,
        what,
        status,
        evidence,
        ...(notesParts.length > 0 ? { notes: notesParts.join(" ") } : {}),
        ...(firstLinked?.size ? { size: firstLinked.size } : {}),
        ledgerIndex: null,
        changedIn: "",
        comparison: true,
        linkedRow: indices[0] ?? null,
        linkedRows: indices,
        searchBlob: `${app} ${displayApp} ${mapping.feature} ${what} ${evidence} ${notesParts.join(" ")}`.toLowerCase(),
      });
    });
  }

  return entries;
}

export function selectActiveSourceAudit(
  sourceAudits: readonly ParitySourceAuditSnapshot[],
  versionId: string,
): {
  snapshot: ParitySourceAuditSnapshot | null;
  byRow: Map<number, ParitySourceAuditRecord>;
  sharedBasisCounts: Map<string, number>;
} {
  const matching = sourceAudits.filter((s) => s.ledgerVersion === versionId);
  const snapshot = matching[matching.length - 1] ?? null;
  const byRow = new Map<number, ParitySourceAuditRecord>();
  const sharedBasisCounts = new Map<string, number>();
  if (snapshot) {
    for (const rec of snapshot.records) {
      byRow.set(rec.row, rec);
      const key = rec.basis.trim();
      if (key) sharedBasisCounts.set(key, (sharedBasisCounts.get(key) ?? 0) + 1);
    }
    for (const scopedRow of snapshot.scope ?? []) {
      if (!byRow.has(scopedRow)) {
        byRow.set(scopedRow, {
          row: scopedRow,
          state: "Awaiting source audit",
          basis: "Independent source audit pending.",
          checks: [],
          pendingQA: [],
          sourceHashes: {},
        });
      }
    }
  }
  return { snapshot, byRow, sharedBasisCounts };
}

export function buildVersionDiffSummary(
  baseRows: readonly ParityIndexedRow[] | readonly { app: string; g: string; feature: string; what: string; status: string; evidence: string }[],
  versions: readonly ParityVersion[],
  versionIndex: number,
  meta?: Pick<ParityLedgerMeta, "appAliases" | "appDisplayNames">,
): ParityVersionDiffSummary {
  const empty: ParityVersionDiffSummary = { added: [], statusMoves: [], revisions: [], evidenceUpdates: [] };
  if (versionIndex <= 0 || !versions[versionIndex]) return empty;
  const before = replayParityRowsAt(baseRows, versions, versionIndex - 1);
  const v = versions[versionIndex]!;
  const addedStart = before.length;
  const added = (v.added ?? []).map((item, offset) => ({
    ledgerIndex: addedStart + offset,
    app: displayParityApp(item.app, meta),
    feature: item.feature,
    status: normalizeParityStatus(item.status),
  }));
  const statusMoves: ParityVersionDiffSummary["statusMoves"] = [];
  const revisions: ParityVersionDiffSummary["revisions"] = [];
  const evidenceUpdates: ParityVersionDiffSummary["evidenceUpdates"] = [];
  for (const c of v.changes ?? []) {
    const prev = before[c.i];
    if (!prev) continue;
    const fromStatus = normalizeParityStatus(prev.status);
    const toStatus = normalizeParityStatus(c.status);
    const feature = c.feature !== undefined ? c.feature : prev.feature;
    const appLabel = displayParityApp(prev.app, meta);
    const reqChanged = Boolean(
      c.requirementRevision ||
        (c.feature !== undefined && c.feature !== prev.feature) ||
        (c.what !== undefined && c.what !== prev.what),
    );
    if (fromStatus !== toStatus) {
      statusMoves.push({ ledgerIndex: c.i, app: appLabel, feature, fromStatus, toStatus });
    } else if (reqChanged) {
      revisions.push({ ledgerIndex: c.i, app: appLabel, feature, status: toStatus });
    } else {
      evidenceUpdates.push({ ledgerIndex: c.i, app: appLabel, feature, status: toStatus });
    }
  }
  return { added, statusMoves, revisions, evidenceUpdates };
}
