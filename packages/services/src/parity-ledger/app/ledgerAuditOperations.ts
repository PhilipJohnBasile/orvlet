// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Source-audit recording, live disk SHA-256 verification, and standalone bundle export helpers
 * for ParityLedgerService (specs/project-parity-ledger.md).
 */
import {
  replayParityRowsAt,
  type ExportParityLedgerRequest,
  type ExportParityLedgerResult,
  type ParitySourceAuditRecord,
  type ParitySourceAuditSnapshot,
  type RecordParitySourceAuditRequest,
  type VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";
import { slugifyProjectName } from "../domain/templates.js";
import type { ParityLedgerStorePort, StoredLedgerData } from "./ports.js";

export async function runRecordSourceAudit(
  store: ParityLedgerStorePort,
  workspacePath: string,
  params: RecordParitySourceAuditRequest,
  now: Date,
): Promise<{ updated: StoredLedgerData; versionId: string }> {
  const resolved = await store.resolveExistingDir(workspacePath, params.workspace.ledgerDir);
  if (!resolved) {
    throw new Error("No parity ledger exists in this workspace yet.");
  }
  if (!params.rowIds.length) {
    throw new Error("Select at least one row ID to record a source audit.");
  }
  const data = await store.readLedger(workspacePath, resolved.ledgerDir, resolved.sourceKind);
  const latestIdx = Math.max(0, data.versions.length - 1);
  const latestVersion = data.versions[latestIdx]?.id ?? "v1";
  const rows = replayParityRowsAt(data.baseRows, data.versions, latestIdx);
  const uniqueIds = [...new Set(params.rowIds)].sort((a, b) => a - b);
  for (const id of uniqueIds) {
    if (!rows[id]) throw new Error(`Row #${id} does not exist in ${latestVersion}.`);
  }
  const sourceHashes = await store.hashWorkspaceFiles(workspacePath, params.sourceFiles);
  const sourceHead = (await store.readGitHead(workspacePath)) ?? "local-workspace-uncommitted";
  const records: ParitySourceAuditRecord[] = uniqueIds.map((row) => ({
    row,
    state: params.state,
    basis: params.basis.trim(),
    ...(params.checks && params.checks.length > 0 ? { checks: params.checks.map((c) => c.trim()).filter(Boolean) } : {}),
    ...(params.pendingQA && params.pendingQA.length > 0
      ? { pendingQA: params.pendingQA.map((q) => q.trim()).filter(Boolean) }
      : {}),
    ...(Object.keys(sourceHashes).length > 0 ? { sourceHashes } : {}),
  }));
  const snapshot: ParitySourceAuditSnapshot = {
    ledgerVersion: latestVersion,
    reviewedUTC: now.toISOString(),
    sourceHead,
    summary: params.summary.trim() || `Source audit wave (${uniqueIds.length} rows)`,
    records,
  };
  const updated: StoredLedgerData = {
    ...data,
    meta: { ...data.meta, updatedUTC: now.toISOString() },
    sourceAudits: [...data.sourceAudits, snapshot],
  };
  await store.writeLedger(workspacePath, updated);
  return { updated, versionId: latestVersion };
}

export async function runVerifySourceAudit(
  store: ParityLedgerStorePort,
  workspacePath: string,
  ledgerDir: string | undefined,
  versionId: string | undefined,
  now: Date,
): Promise<VerifyParitySourceAuditResult> {
  const resolved = await store.resolveExistingDir(workspacePath, ledgerDir);
  if (!resolved) {
    throw new Error("No parity ledger exists in this workspace.");
  }
  const data = await store.readLedger(workspacePath, resolved.ledgerDir, resolved.sourceKind);
  const targetVersion = versionId ?? data.versions[data.versions.length - 1]?.id ?? "v1";
  const matching = data.sourceAudits.filter((s) => s.ledgerVersion === targetVersion);
  const latest = matching[matching.length - 1];
  const currentGitHead = await store.readGitHead(workspacePath);
  const checkedUTC = now.toISOString();
  if (!latest) {
    return {
      ledgerVersion: targetVersion,
      snapshotHead: "",
      currentGitHead,
      headMatches: null,
      checkedUTC,
      totalFiles: 0,
      verifiedCount: 0,
      driftedCount: 0,
      missingCount: 0,
      outsideCount: 0,
      files: [],
    };
  }
  const expected: Record<string, string> = {};
  for (const rec of latest.records) {
    for (const [filePath, sha] of Object.entries(rec.sourceHashes ?? {})) {
      if (!expected[filePath]) expected[filePath] = sha;
    }
  }
  const files = await store.verifyWorkspaceFileHashes(workspacePath, expected);
  return {
    ledgerVersion: targetVersion,
    snapshotHead: latest.sourceHead,
    currentGitHead,
    headMatches: currentGitHead && latest.sourceHead ? currentGitHead === latest.sourceHead : null,
    checkedUTC,
    totalFiles: files.length,
    verifiedCount: files.filter((f) => f.status === "verified").length,
    driftedCount: files.filter((f) => f.status === "drifted").length,
    missingCount: files.filter((f) => f.status === "missing").length,
    outsideCount: files.filter((f) => f.status === "outside-workspace").length,
    files,
  };
}

export async function runExportBundle(
  store: ParityLedgerStorePort,
  workspacePath: string,
  params: ExportParityLedgerRequest,
  now: Date,
): Promise<ExportParityLedgerResult> {
  const resolved = await store.resolveExistingDir(workspacePath, params.workspace.ledgerDir);
  if (!resolved) {
    throw new Error("No parity ledger exists in this workspace to export.");
  }
  const data = await store.readLedger(workspacePath, resolved.ledgerDir, resolved.sourceKind);
  const exportedUTC = now.toISOString();
  const exportMeta = {
    ...data.meta,
    ...(params.projectName?.trim() ? { projectName: params.projectName.trim() } : {}),
    ...(params.subtitle?.trim() ? { subtitle: params.subtitle.trim() } : {}),
    ...(params.description?.trim() ? { description: params.description.trim() } : {}),
  };
  const exportData: StoredLedgerData = { ...data, meta: exportMeta };
  const slug = slugifyProjectName(exportMeta.projectName);
  const exportDir = params.exportDir?.trim() || `.orvlet/parity-ledger-export/${slug}`;
  const written = await store.writeExportBundle(workspacePath, exportDir, exportData, exportedUTC);
  const latestIdx = Math.max(0, data.versions.length - 1);
  const rows = replayParityRowsAt(data.baseRows, data.versions, latestIdx);
  return {
    ...written,
    rowCount: rows.length,
    versionId: data.versions[latestIdx]?.id ?? "v1",
    exportedUTC,
  };
}
