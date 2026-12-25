// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure bundle import parser and lossless delta-encoded source-audit shard decoder
 * for Project Parity Ledger (specs/project-parity-ledger.md).
 */
import type {
  ParityComparatorMapping,
  ParityComparatorProduct,
  ParityLedgerMeta,
  ParityRow,
  ParitySourceAuditRecord,
  ParitySourceAuditSnapshot,
  ParityVersion,
} from "@orvlet/shared/parity-ledger";
import { normalizeParityStatus } from "@orvlet/shared/parity-ledger";
import { buildDefaultMeta } from "./templates.js";

function normalizeAuditRecord(raw: unknown): ParitySourceAuditRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const rowId = typeof r.row === "number" ? r.row : typeof r.id === "number" ? r.id : NaN;
  if (!Number.isInteger(rowId) || rowId < 0) return null;
  const state = String(r.state ?? "Partly integrated") as ParitySourceAuditRecord["state"];
  const basis = String(r.basis ?? "");
  const checks = Array.isArray(r.checks) ? r.checks.map(String) : undefined;
  const pendingQA = Array.isArray(r.pendingQA) ? r.pendingQA.map(String) : undefined;
  const sourceHashes =
    r.sourceHashes && typeof r.sourceHashes === "object"
      ? (r.sourceHashes as Record<string, string>)
      : undefined;
  return {
    row: rowId,
    state,
    basis,
    ...(checks ? { checks } : {}),
    ...(pendingQA ? { pendingQA } : {}),
    ...(sourceHashes ? { sourceHashes } : {}),
  };
}

/**
 * Decodes Orvlet $delta: 1 implementation-review shards (identical to docs/orvlet-parity-ledger.html)
 * so legacy docs/parity-data/implementation-reviews/part-*.json load losslessly.
 */
export function decodeSourceAuditSnapshots(rawSnapshots: readonly unknown[]): ParitySourceAuditSnapshot[] {
  const out: ParitySourceAuditSnapshot[] = [];
  let previous: {
    scope: number[] | undefined;
    records: ParitySourceAuditRecord[];
    byRow: Map<number, ParitySourceAuditRecord>;
  } | null = null;
  for (const item of rawSnapshots) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const ledgerVersion = String(raw.ledgerVersion ?? "");
    const reviewedUTC = String(raw.reviewedUTC ?? "");
    const sourceHead = String(raw.sourceHead ?? "");
    const summary = String(raw.summary ?? raw.scopeLabel ?? "");
    const rawScope = Array.isArray(raw.scope)
      ? raw.scope.filter((id): id is number => typeof id === "number" && Number.isInteger(id) && id >= 0)
      : undefined;
    let scope: number[] | undefined = rawScope;
    let records: ParitySourceAuditRecord[] = [];
    if (raw.$delta === 1 && previous) {
      if (scope === undefined) scope = previous.scope;
      const byRow: Map<number, ParitySourceAuditRecord> = new Map(previous.byRow);
      const removed = Array.isArray(raw.remove) ? (raw.remove as number[]) : [];
      for (const id of removed) byRow.delete(id);
      const addedIds: number[] = [];
      const upserts = Array.isArray(raw.upsert) ? raw.upsert : [];
      for (const u of upserts) {
        const rec = normalizeAuditRecord(u);
        if (!rec) continue;
        if (!byRow.has(rec.row)) addedIds.push(rec.row);
        byRow.set(rec.row, rec);
      }
      const orderIds = Array.isArray(raw.order)
        ? (raw.order as number[])
        : previous.records
            .map((r) => r.row)
            .filter((id) => byRow.has(id))
            .concat(addedIds);
      records = orderIds.map((id) => byRow.get(id)).filter((r): r is ParitySourceAuditRecord => Boolean(r));
      previous = { scope, records, byRow };
    } else if (Array.isArray(raw.records)) {
      records = raw.records
        .map(normalizeAuditRecord)
        .filter((r): r is ParitySourceAuditRecord => Boolean(r));
      previous = {
        scope,
        records,
        byRow: new Map(records.map((r) => [r.row, r])),
      };
    }
    out.push({
      ledgerVersion,
      reviewedUTC,
      sourceHead,
      summary,
      ...(scope ? { scope } : {}),
      records,
    });
  }
  return out;
}

/**
 * Losslessly delta-encodes consecutive source-audit snapshots using the same $delta: 1
 * wire format as scripts/lib/ledger-data.mjs so large multi-hundred-version ledgers
 * export and save compactly without losing any historical wave.
 */
export function encodeSourceAuditSnapshots(snapshots: readonly ParitySourceAuditSnapshot[]): unknown[] {
  const out: unknown[] = [];
  let prev: ParitySourceAuditSnapshot | null = null;
  let prevByRow = new Map<number, string>();
  let prevScopeJson = "";
  for (const current of snapshots) {
    const curScopeJson = JSON.stringify(current.scope ?? null);
    const curByRow = new Map<number, string>(current.records.map((r) => [r.row, JSON.stringify(r)]));
    if (!prev) {
      out.push(current);
      prev = current;
      prevByRow = curByRow;
      prevScopeJson = curScopeJson;
      continue;
    }
    const upsert: ParitySourceAuditRecord[] = [];
    const remove: number[] = [];
    for (const rec of current.records) {
      if (prevByRow.get(rec.row) !== curByRow.get(rec.row)) upsert.push(rec);
    }
    for (const rec of prev.records) {
      if (!curByRow.has(rec.row)) remove.push(rec.row);
    }
    const defaultOrder = prev.records
      .filter((r) => curByRow.has(r.row))
      .map((r) => r.row)
      .concat(current.records.filter((r) => !prevByRow.has(r.row)).map((r) => r.row));
    const nextOrder = current.records.map((r) => r.row);
    const orderChanged =
      nextOrder.length !== defaultOrder.length || nextOrder.some((id, idx) => id !== defaultOrder[idx]);
    const delta: Record<string, unknown> = {
      $delta: 1,
      ledgerVersion: current.ledgerVersion,
      reviewedUTC: current.reviewedUTC,
      sourceHead: current.sourceHead,
      summary: current.summary,
    };
    if (curScopeJson !== prevScopeJson && current.scope) delta.scope = current.scope;
    if (upsert.length > 0) delta.upsert = upsert;
    if (remove.length > 0) delta.remove = remove;
    if (orderChanged) delta.order = nextOrder;
    out.push(JSON.stringify(delta).length < JSON.stringify(current).length ? delta : current);
    prev = current;
    prevByRow = curByRow;
    prevScopeJson = curScopeJson;
  }
  return out;
}

export function parsePortableBundleJson(
  bundleJson: string,
  overrides: { projectName?: string; subtitle?: string; description?: string; now: Date },
): {
  meta: ParityLedgerMeta;
  baseRows: ParityRow[];
  versions: ParityVersion[];
  comparators: ParityComparatorProduct[];
  mappings: ParityComparatorMapping[];
  sourceAudits: ParitySourceAuditSnapshot[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bundleJson);
  } catch {
    throw new Error("Invalid JSON bundle: could not parse JSON.");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid JSON bundle: expected a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  const rawBase = Array.isArray(obj.baseRows)
    ? obj.baseRows
    : Array.isArray(obj.data)
      ? obj.data
      : null;
  const rawVersions = Array.isArray(obj.versions) ? obj.versions : null;
  if (!rawBase || !rawVersions || rawVersions.length === 0) {
    throw new Error("Invalid JSON bundle: requires baseRows (or data) and at least one version in versions.");
  }
  const baseRows: ParityRow[] = rawBase.map((row, idx) => {
    if (!row || typeof row !== "object") {
      throw new Error(`Invalid row at index ${idx} in imported bundle.`);
    }
    const r = row as Record<string, unknown>;
    return {
      app: String(r.app ?? "General").trim() || "General",
      g: String(r.g ?? "core").trim() || "core",
      feature: String(r.feature ?? `Feature #${idx}`).trim(),
      what: String(r.what ?? "").trim(),
      status: normalizeParityStatus(String(r.status ?? "Partial")),
      evidence: String(r.evidence ?? "").trim(),
      ...(r.notes ? { notes: String(r.notes) } : {}),
      ...(r.size ? { size: String(r.size) } : {}),
      ...(r.ownerPrerequisite ? { ownerPrerequisite: String(r.ownerPrerequisite) } : {}),
    };
  });
  const versions = rawVersions as ParityVersion[];
  const rawMeta = obj.meta && typeof obj.meta === "object" ? (obj.meta as Partial<ParityLedgerMeta>) : {};
  const meta = buildDefaultMeta({
    projectName: overrides.projectName || rawMeta.projectName || "Imported Parity Ledger",
    ...(overrides.subtitle || rawMeta.subtitle ? { subtitle: overrides.subtitle || rawMeta.subtitle } : {}),
    ...(overrides.description || rawMeta.description ? { description: overrides.description || rawMeta.description } : {}),
    ...(rawMeta.ownerLabel ? { ownerLabel: rawMeta.ownerLabel } : {}),
    ...(rawMeta.groups ? { groups: rawMeta.groups } : {}),
    ...(rawMeta.appAliases ? { appAliases: rawMeta.appAliases } : {}),
    ...(rawMeta.appDisplayNames ? { appDisplayNames: rawMeta.appDisplayNames } : {}),
    now: overrides.now,
  });
  const comparators = Array.isArray(obj.comparators) ? (obj.comparators as ParityComparatorProduct[]) : [];
  const mappings = Array.isArray(obj.mappings) ? (obj.mappings as ParityComparatorMapping[]) : [];
  const sourceAudits = Array.isArray(obj.sourceAudits) ? decodeSourceAuditSnapshots(obj.sourceAudits) : [];
  return { meta, baseRows, versions, comparators, mappings, sourceAudits };
}
