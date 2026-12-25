// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Pure type definitions and status constants for the Project Parity Ledger
 * (specs/project-parity-ledger.md). Leaf module with zero internal imports.
 */

export const PARITY_STATUSES = [
  "Have",
  "Partial",
  "Missing",
  "Blocked on owner",
  "Out of scope",
] as const;

export type ParityStatus = (typeof PARITY_STATUSES)[number];
export type ParityDisplayStatus = ParityStatus | "Needs review";

export const PARITY_SIZES = ["S", "M", "L", ""] as const;
export type ParitySize = (typeof PARITY_SIZES)[number];

export const PARITY_SOURCE_AUDIT_STATES = [
  "Fully integrated",
  "Partly integrated",
  "Not integrated",
  "Awaiting source audit",
] as const;

export type ParitySourceAuditState = (typeof PARITY_SOURCE_AUDIT_STATES)[number];

export const PARITY_TEMPLATE_IDS = [
  "blank",
  "competitive-parity",
  "client-delivery",
  "release-readiness",
] as const;

export type ParityTemplateId = (typeof PARITY_TEMPLATE_IDS)[number];

export interface ParityLedgerWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
  /** Optional workspace-relative directory override (e.g. ".orvlet/parity-ledger" or "docs/parity-data"). */
  ledgerDir?: string;
}

export interface ParityLedgerMeta {
  schemaVersion: 1;
  projectName: string;
  subtitle: string;
  description: string;
  ownerLabel: string;
  createdUTC: string;
  updatedUTC: string;
  groups: Record<string, string>;
  /** Maps raw/legacy app keys to canonical app keys before aggregation and filtering. */
  appAliases?: Record<string, string>;
  /** Maps canonical app keys to human-readable display names in UI and exports. */
  appDisplayNames?: Record<string, string>;
}

export interface ParityRequirementRevision {
  fromVersion: string | null;
  reason: string;
  authority: string;
  authorizedUTC: string;
  acceptance: string[];
  original: {
    feature: string;
    what: string;
    status: string;
    evidence?: string;
    notes?: string;
  };
}

export interface ParityScopeDecision {
  fromVersion: string;
  basis: string;
  reason: string;
  receipt: string;
  authority: string;
  authorizedUTC: string;
  original: {
    status: string;
  };
}

export interface ParityRow {
  app: string;
  g: string;
  feature: string;
  what: string;
  status: string;
  evidence: string;
  notes?: string;
  size?: string;
  ownerPrerequisite?: string;
  requirementRevision?: ParityRequirementRevision;
  scopeDecision?: ParityScopeDecision;
}

export interface ParityIndexedRow extends ParityRow {
  ledgerIndex: number;
  changedIn: string;
  comparison?: false;
}

export interface ParityRowChange {
  i: number;
  status: string;
  evidence?: string;
  notes?: string;
  size?: string;
  feature?: string;
  what?: string;
  ownerPrerequisite?: string;
  requirementRevision?: ParityRequirementRevision;
  scopeDecision?: ParityScopeDecision;
}

export interface ParityVersion {
  id: string;
  date: string;
  title: string;
  notes: string[];
  added?: ParityRow[];
  changes: ParityRowChange[];
}

export interface ParityComparatorProduct {
  name: string;
  group?: string;
  type?: string;
  url?: string;
  website?: string;
  repository?: string;
  notes?: string;
}

export interface ParityComparatorMapping {
  app: string;
  g?: string;
  feature: string;
  what?: string;
  ledgerRow?: number | null;
  rowIndices?: number[];
  assessment?: string;
  proposal?: string;
  source?: string;
  notes?: string;
}

export interface ParitySourceAuditRecord {
  row: number;
  state: ParitySourceAuditState;
  basis: string;
  checks?: string[];
  pendingQA?: string[];
  sourceHashes?: Record<string, string>;
}

export interface ParitySourceAuditSnapshot {
  ledgerVersion: string;
  reviewedUTC: string;
  sourceHead: string;
  summary: string;
  scope?: number[];
  records: ParitySourceAuditRecord[];
}

export interface ParityLedgerDiscovery {
  found: boolean;
  workspaceKey: string;
  ledgerDir: string | null;
  sourceKind: "orvlet-project" | "docs-parity-data" | "custom" | null;
  dataVersion: string | null;
  projectName: string | null;
  rowCount: number;
  isRemoteUnsupported?: boolean;
}

export interface ParityLedgerSnapshot {
  workspaceKey: string;
  ledgerDir: string;
  sourceKind: "orvlet-project" | "docs-parity-data" | "custom";
  meta: ParityLedgerMeta;
  baseRows: ParityRow[];
  versions: ParityVersion[];
  comparators: ParityComparatorProduct[];
  mappings: ParityComparatorMapping[];
  sourceAudits: ParitySourceAuditSnapshot[];
  gitHead: string | null;
}

export interface CreateParityLedgerRequest {
  workspace: ParityLedgerWorkspaceRef;
  projectName: string;
  subtitle?: string;
  description?: string;
  ownerLabel?: string;
  templateId: ParityTemplateId;
  ledgerDir?: string;
}

export interface ImportParityLedgerRequest {
  workspace: ParityLedgerWorkspaceRef;
  projectName?: string;
  subtitle?: string;
  description?: string;
  bundleJson: string;
  ledgerDir?: string;
}

export interface AppendParityVersionRequest {
  workspace: ParityLedgerWorkspaceRef;
  title: string;
  notes?: string[];
  added?: ParityRow[];
  changes?: ParityRowChange[];
}

export interface UpsertParityComparatorRequest {
  workspace: ParityLedgerWorkspaceRef;
  product: ParityComparatorProduct;
  mappings?: ParityComparatorMapping[];
}

export interface RecordParitySourceAuditRequest {
  workspace: ParityLedgerWorkspaceRef;
  summary: string;
  rowIds: number[];
  state: ParitySourceAuditState;
  basis: string;
  checks?: string[];
  pendingQA?: string[];
  sourceFiles: string[];
}

export interface ParityPinnedFileCheck {
  path: string;
  expectedSha256: string;
  actualSha256: string | null;
  status: "verified" | "drifted" | "missing" | "outside-workspace";
}

export interface VerifyParitySourceAuditResult {
  ledgerVersion: string;
  snapshotHead: string;
  currentGitHead: string | null;
  headMatches: boolean | null;
  checkedUTC: string;
  totalFiles: number;
  verifiedCount: number;
  driftedCount: number;
  missingCount: number;
  outsideCount: number;
  files: ParityPinnedFileCheck[];
}

export interface ExportParityLedgerRequest {
  workspace: ParityLedgerWorkspaceRef;
  exportDir?: string;
  projectName?: string;
  subtitle?: string;
  description?: string;
}

export interface ExportParityLedgerResult {
  exportDir: string;
  htmlPath: string;
  dataDir: string;
  manifestPath: string;
  rowCount: number;
  versionId: string;
  exportedUTC: string;
}

export interface ParityLedgerChangeEvent {
  workspaceKey: string;
  ledgerDir: string;
  versionId: string;
}

export interface ParityCounts {
  total: number;
  Have: number;
  Partial: number;
  Missing: number;
  "Blocked on owner": number;
  "Out of scope": number;
}

export interface ParityComparatorBarStats {
  app: string;
  displayName?: string;
  Have: number;
  Partial: number;
  Missing: number;
  blocked: number;
  oos: number;
  review: number;
  direct: number;
  shared: number;
  total: number;
}

export interface ParityRowHistoryEvent {
  versionIndex: number;
  versionId: string;
  date: string;
  kind: "Added" | "Status" | "Revision" | "Evidence";
  prevStatus?: ParityStatus;
  status: ParityStatus;
}
