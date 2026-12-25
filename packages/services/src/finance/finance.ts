// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Private financial workspace on the Local Host (specs/personal-finance-workspace.md, row 1485):
// read-only connections to statement files the user selects, source-bound reports and temporary
// reports that store nothing. No bank, aggregator or network is contacted and nothing moves money.
import { ServiceChannels } from "@orvlet/shared";
import type {
  ActionDecision,
  FinanceConnection,
  FinanceGoal,
  FinanceReport,
  ImportRecord,
} from "@orvlet/shared/finance";
import { createServiceDescriptor } from "../descriptors.js";

export type FinanceReportKind = FinanceReport["kind"];

export interface FinanceOverview {
  connections: FinanceConnection[];
  imports: ImportRecord[];
  goals: FinanceGoal[];
  /** Reports stored by ordinary (non-temporary) runs. Temporary runs never add one. */
  storedReportCount: number;
}

export interface FinanceImportInput {
  connectionId: string;
  /** An absolute path the user selected (a .csv, .ofx or .qfx file of at most 10 MiB). */
  filePath: string;
  accountId: string;
  currency?: string;
  statementDate?: string;
  dateFormat?: "iso" | "mdy" | "dmy";
  closingBalance?: string;
}

export interface FinanceReportInput {
  kind: FinanceReportKind;
  /** A temporary report is computed from the store and writes nothing. */
  temporary: boolean;
  connectionId?: string;
  from?: string;
  to?: string;
  horizonDays?: number;
}

export interface FinanceReportResult {
  report: FinanceReport;
  /** Plain text with the statement date and currency on every line. */
  text: string;
  temporary: boolean;
  /** Optional-summary input built from the report text only (no raw ledger rows). */
  summaryPrompt: string;
}

export interface IFinanceService {
  getOverview(): Promise<FinanceOverview>;
  connect(input: { label: string }): Promise<FinanceOverview>;
  importStatement(input: FinanceImportInput): Promise<{ record: ImportRecord; overview: FinanceOverview }>;
  setGoal(input: { connectionId: string; name: string; accountId: string; currency: string; target: string }): Promise<FinanceOverview>;
  /** Deletes the connection and everything derived from it, including stored reports. */
  disconnect(input: { connectionId: string }): Promise<{ removed: { transactions: number; imports: number; goals: number; reports: number }; overview: FinanceOverview }>;
  report(input: FinanceReportInput): Promise<FinanceReportResult>;
  /** Read-only admission: only read, list, import, analyze and summarize are ever admitted. */
  admitAction(input: { connectionId: string; kind: string }): Promise<ActionDecision>;
}

export const IFinanceService = createServiceDescriptor<IFinanceService>(ServiceChannels.Finance);
