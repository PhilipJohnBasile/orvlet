// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Ports required by ParityLedgerService (specs/project-parity-ledger.md).
 * Adapters wire these to Node fs, crypto, realPathContainment, and hardened-git; tests pass fakes.
 */
import type {
  ParityComparatorMapping,
  ParityComparatorProduct,
  ParityLedgerMeta,
  ParityPinnedFileCheck,
  ParityRow,
  ParitySourceAuditSnapshot,
  ParityVersion,
} from "@orvlet/shared/parity-ledger";

export interface StoredLedgerData {
  ledgerDir: string;
  sourceKind: "orvlet-project" | "docs-parity-data" | "custom";
  meta: ParityLedgerMeta;
  baseRows: ParityRow[];
  versions: ParityVersion[];
  comparators: ParityComparatorProduct[];
  mappings: ParityComparatorMapping[];
  sourceAudits: ParitySourceAuditSnapshot[];
}

export interface ParityLedgerStorePort {
  resolveExistingDir(workspacePath: string, overrideDir?: string): Promise<{
    ledgerDir: string;
    sourceKind: "orvlet-project" | "docs-parity-data" | "custom";
  } | null>;
  discoverLedgerFast?(
    workspacePath: string,
    ledgerDir: string,
  ): Promise<{ projectName: string; dataVersion: string; rowCount: number } | null>;
  readLedger(workspacePath: string, ledgerDir: string, sourceKind: StoredLedgerData["sourceKind"]): Promise<StoredLedgerData>;
  writeLedger(workspacePath: string, data: StoredLedgerData): Promise<void>;
  hashWorkspaceFiles(workspacePath: string, relativePaths: readonly string[]): Promise<Record<string, string>>;
  verifyWorkspaceFileHashes(
    workspacePath: string,
    expectedHashes: Readonly<Record<string, string>>,
  ): Promise<ParityPinnedFileCheck[]>;
  writeExportBundle(
    workspacePath: string,
    exportDir: string,
    data: StoredLedgerData,
    exportedUTC: string,
  ): Promise<{ exportDir: string; htmlPath: string; dataDir: string; manifestPath: string }>;
  readGitHead(workspacePath: string): Promise<string | null>;
}

export interface ParityLedgerLogger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface ParityLedgerServiceDeps {
  store: ParityLedgerStorePort;
  isRemoteIdentity?: (identity: string) => boolean;
  now?: () => Date;
  logger?: ParityLedgerLogger;
}
