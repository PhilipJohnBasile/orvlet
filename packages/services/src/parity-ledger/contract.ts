// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Project Parity Ledger public contract (specs/project-parity-ledger.md):
 * the Local Host service that owns reading, creating, importing, append-only versioning,
 * live disk SHA-256 source-audit verification, and shareable bundle export for any project.
 */
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type {
  AppendParityVersionRequest,
  CreateParityLedgerRequest,
  ExportParityLedgerRequest,
  ExportParityLedgerResult,
  ImportParityLedgerRequest,
  ParityLedgerChangeEvent,
  ParityLedgerDiscovery,
  ParityLedgerSnapshot,
  ParityLedgerWorkspaceRef,
  RecordParitySourceAuditRequest,
  UpsertParityComparatorRequest,
  VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";
import { createServiceDescriptor } from "../descriptors.js";

export type {
  AppendParityVersionRequest,
  CreateParityLedgerRequest,
  ExportParityLedgerRequest,
  ExportParityLedgerResult,
  ImportParityLedgerRequest,
  ParityLedgerChangeEvent,
  ParityLedgerDiscovery,
  ParityLedgerSnapshot,
  ParityLedgerWorkspaceRef,
  RecordParitySourceAuditRequest,
  UpsertParityComparatorRequest,
  VerifyParitySourceAuditResult,
} from "@orvlet/shared/parity-ledger";

export interface IParityLedgerService {
  /** Detects an existing ledger in the workspace without mutating disk. */
  discoverLedger(params: { workspace: ParityLedgerWorkspaceRef }): Promise<ParityLedgerDiscovery>;
  /** Loads the full workspace ledger snapshot, or null when none exists yet. */
  loadLedger(params: { workspace: ParityLedgerWorkspaceRef }): Promise<ParityLedgerSnapshot | null>;
  /** Initializes a new project parity ledger from a starter template. */
  createLedger(params: CreateParityLedgerRequest): Promise<ParityLedgerSnapshot>;
  /** Initializes a workspace ledger by importing a portable JSON bundle. */
  importLedger(params: ImportParityLedgerRequest): Promise<ParityLedgerSnapshot>;
  /** Appends an immutable v(N+1) version with new rows and/or row assessment updates. */
  appendVersion(params: AppendParityVersionRequest): Promise<ParityLedgerSnapshot>;
  /** Adds or updates a comparator product and optional shared comparator mappings. */
  upsertComparator(params: UpsertParityComparatorRequest): Promise<ParityLedgerSnapshot>;
  /** Hashes real workspace source files on disk, resolves Git HEAD, and records an audit wave. */
  recordSourceAudit(params: RecordParitySourceAuditRequest): Promise<ParityLedgerSnapshot>;
  /** Live-verifies pinned sourceHashes in the active source audit against current disk bytes. */
  verifySourceAudit(params: { workspace: ParityLedgerWorkspaceRef; versionId?: string }): Promise<VerifyParitySourceAuditResult>;
  /** Exports a standalone, offline-ready Clean Pro HTML + JSON ledger bundle for sharing. */
  exportBundle(params: ExportParityLedgerRequest): Promise<ExportParityLedgerResult>;
  /** Emitted after any successful write to a workspace ledger. */
  readonly onDidChangeLedger: Event<ParityLedgerChangeEvent>;
}

export const IParityLedgerService = createServiceDescriptor<IParityLedgerService>(ServiceChannels.ParityLedger);
