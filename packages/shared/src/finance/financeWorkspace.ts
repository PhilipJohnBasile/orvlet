// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local private financial workspace (specs/personal-finance-workspace.md, row 1485): read-only
// connections to user-selected statement files, reconciliation, source-bound reports, disconnect
// purge and temporary sessions. Local-first: the only I/O is one JSON file the caller names.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  normalizeMerchant,
  type SpendingRow,
  type SubscriptionRow,
  type UpcomingPaymentRow,
} from "./financeAnalysis.js";
import {
  dayNumber,
  FinanceError,
  normalizeCurrency,
  parseAmountToMinor,
  type FinanceTransaction,
  type ImportRecord,
  type ParsedStatement,
  type Provenance,
} from "./financeModel.js";

export interface FinanceConnection {
  id: string;
  label: string;
  /** Always "read-only": the workspace has no write path to any account. */
  access: "read-only";
  connectedAt: string;
}

export interface FinanceGoal {
  id: string;
  name: string;
  accountId: string;
  currency: string;
  targetMinor: number;
  connectionId: string;
}

export interface GoalProgressRow extends Provenance {
  goalId: string;
  name: string;
  targetMinor: number;
  savedMinor: number | null;
  remainingMinor: number | null;
  /** null when no statement with a closing balance exists for the account. */
  percent: number | null;
}

export type FinanceReport =
  | { kind: "spending"; rows: SpendingRow[] }
  | { kind: "subscriptions"; rows: SubscriptionRow[] }
  | { kind: "upcoming"; rows: UpcomingPaymentRow[] }
  | { kind: "goals"; rows: GoalProgressRow[] };

export interface StoredReport {
  id: string;
  createdAt: string;
  connectionIds: string[];
  report: FinanceReport;
  text: string;
}

export interface ActionDecision {
  admitted: boolean;
  reason: string;
}

interface StoreShape {
  version: 1;
  connections: FinanceConnection[];
  imports: ImportRecord[];
  transactions: FinanceTransaction[];
  goals: FinanceGoal[];
  reports: StoredReport[];
}

const READ_KINDS = new Set(["read", "list", "import", "analyze", "summarize"]);

function sha(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 24);
}

export class FinanceWorkspace {
  private constructor(
    private readonly filePath: string | undefined,
    private data: StoreShape,
    private readonly categoryRules: Array<{ contains: string; category: string }>,
    private readonly clock: () => Date,
  ) {}

  static async open(options: {
    filePath?: string;
    categoryRules?: Array<{ contains: string; category: string }>;
    clock?: () => Date;
  } = {}): Promise<FinanceWorkspace> {
    let data: StoreShape = { version: 1, connections: [], imports: [], transactions: [], goals: [], reports: [] };
    if (options.filePath) {
      try {
        data = JSON.parse(await readFile(options.filePath, "utf8")) as StoreShape;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return new FinanceWorkspace(
      options.filePath,
      data,
      (options.categoryRules ?? []).map((r) => ({ contains: r.contains.toLowerCase(), category: r.category })),
      options.clock ?? (() => new Date()),
    );
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data), { mode: 0o600 });
    await rename(tmp, this.filePath);
  }

  private requireConnection(id: string): FinanceConnection {
    const c = this.data.connections.find((x) => x.id === id);
    if (!c) throw new FinanceError("unknown_connection", `No connected finance source "${id}".`);
    return c;
  }

  connections(): FinanceConnection[] {
    return this.data.connections.map((c) => ({ ...c }));
  }

  async connect(label: string): Promise<FinanceConnection> {
    if (!label.trim()) throw new FinanceError("invalid_input", "A connection label is required.");
    const connection: FinanceConnection = {
      id: `fin-${randomUUID()}`,
      label: label.trim(),
      access: "read-only",
      connectedAt: this.clock().toISOString(),
    };
    this.data.connections.push(connection);
    await this.persist();
    return { ...connection };
  }

  private categorize(description: string): string {
    const lower = description.toLowerCase();
    return this.categoryRules.find((r) => lower.includes(r.contains))?.category ?? "uncategorized";
  }

  /** Reconciles a parsed statement into the connection: overlapping statements never double-count. */
  async importStatement(connectionId: string, statement: ParsedStatement, sourceName: string): Promise<ImportRecord> {
    this.requireConnection(connectionId);
    const importId = `imp-${randomUUID()}`;
    const stored = this.data.transactions.filter((t) => t.connectionId === connectionId);
    const keyOf = (accountId: string, t: { postedDate: string; amountMinor: number; description: string; externalId?: string }) =>
      t.externalId
        ? `x|${accountId}|${statement.currency}|${t.externalId}`
        : `f|${accountId}|${statement.currency}|${t.postedDate}|${t.amountMinor}|${normalizeMerchant(t.description) || t.description.toLowerCase()}`;
    const existingByKey = new Map<string, FinanceTransaction[]>();
    for (const t of stored) {
      const k = keyOf(t.accountId, { ...t, externalId: t.externalId });
      const list = existingByKey.get(k) ?? [];
      list.push(t);
      existingByKey.set(k, list);
    }
    const incomingByKey = new Map<string, ParsedStatement["transactions"]>();
    for (const t of statement.transactions) {
      const k = keyOf(statement.accountId, t);
      const list = incomingByKey.get(k) ?? [];
      list.push(t);
      incomingByKey.set(k, list);
    }
    let added = 0;
    let duplicates = 0;
    for (const [key, incoming] of incomingByKey) {
      const existing = existingByKey.get(key) ?? [];
      for (const [i, t] of incoming.entries()) {
        const match = existing[i];
        if (match) {
          duplicates += 1;
          if (!match.sourceImportIds.includes(importId)) match.sourceImportIds.push(importId);
          if (statement.statementDate > match.statementDate) match.statementDate = statement.statementDate;
        } else {
          added += 1;
          this.data.transactions.push({
            id: sha(`${connectionId}|${key}|${i}`),
            connectionId,
            accountId: statement.accountId,
            postedDate: t.postedDate,
            description: t.description,
            amountMinor: t.amountMinor,
            currency: statement.currency,
            statementDate: statement.statementDate,
            sourceImportIds: [importId],
            ...(t.externalId ? { externalId: t.externalId } : {}),
            category: this.categorize(t.description),
          });
        }
      }
    }
    this.pairInternalTransfers(connectionId);
    const record: ImportRecord = {
      id: importId,
      connectionId,
      sourceName,
      accountId: statement.accountId,
      currency: statement.currency,
      statementDate: statement.statementDate,
      statementDateSource: statement.statementDateSource,
      ...(statement.closingBalanceMinor !== undefined ? { closingBalanceMinor: statement.closingBalanceMinor } : {}),
      importedAt: this.clock().toISOString(),
      transactionCount: statement.transactions.length,
      addedCount: added,
      duplicateCount: duplicates,
    };
    this.data.imports.push(record);
    await this.persist();
    return { ...record };
  }

  /** Opposite movements on two own accounts (same currency, within 3 days) are one transfer. */
  private pairInternalTransfers(connectionId: string): void {
    const list = this.data.transactions
      .filter((t) => t.connectionId === connectionId)
      .sort((a, b) => a.postedDate.localeCompare(b.postedDate) || a.id.localeCompare(b.id));
    for (const t of list) delete t.internalTransferWith;
    for (const out of list) {
      if (out.amountMinor >= 0 || out.internalTransferWith) continue;
      const mate = list.find(
        (c) =>
          c.amountMinor === -out.amountMinor &&
          c.currency === out.currency &&
          c.accountId !== out.accountId &&
          !c.internalTransferWith &&
          Math.abs(dayNumber(c.postedDate) - dayNumber(out.postedDate)) <= 3,
      );
      if (mate) {
        out.internalTransferWith = mate.id;
        mate.internalTransferWith = out.id;
      }
    }
  }

  /** Removes the connection and everything derived from it: transactions, imports, goals, stored reports. */
  async disconnect(connectionId: string): Promise<{ transactions: number; imports: number; goals: number; reports: number }> {
    this.requireConnection(connectionId);
    const before = {
      transactions: this.data.transactions.length,
      imports: this.data.imports.length,
      goals: this.data.goals.length,
      reports: this.data.reports.length,
    };
    this.data.connections = this.data.connections.filter((c) => c.id !== connectionId);
    this.data.transactions = this.data.transactions.filter((t) => t.connectionId !== connectionId);
    this.data.imports = this.data.imports.filter((i) => i.connectionId !== connectionId);
    this.data.goals = this.data.goals.filter((g) => g.connectionId !== connectionId);
    this.data.reports = this.data.reports.filter((r) => !r.connectionIds.includes(connectionId));
    await this.persist();
    return {
      transactions: before.transactions - this.data.transactions.length,
      imports: before.imports - this.data.imports.length,
      goals: before.goals - this.data.goals.length,
      reports: before.reports - this.data.reports.length,
    };
  }

  transactions(connectionIds?: string[]): FinanceTransaction[] {
    return this.data.transactions
      .filter((t) => !connectionIds || connectionIds.includes(t.connectionId))
      .map((t) => ({ ...t, sourceImportIds: [...t.sourceImportIds] }));
  }

  goals(connectionIds?: string[]): FinanceGoal[] {
    const ids = connectionIds ? new Set(connectionIds) : null;
    return this.data.goals.filter((g) => !ids || ids.has(g.connectionId)).map((g) => ({ ...g }));
  }

  imports(): ImportRecord[] {
    return this.data.imports.map((i) => ({ ...i }));
  }

  async setGoal(input: {
    connectionId: string;
    name: string;
    accountId: string;
    currency: string;
    target: string;
  }): Promise<FinanceGoal> {
    this.requireConnection(input.connectionId);
    const currency = normalizeCurrency(input.currency);
    const goal: FinanceGoal = {
      id: `goal-${randomUUID()}`,
      name: input.name.trim(),
      accountId: input.accountId,
      currency,
      targetMinor: parseAmountToMinor(input.target, currency),
      connectionId: input.connectionId,
    };
    this.data.goals.push(goal);
    await this.persist();
    return { ...goal };
  }

  goalProgress(connectionIds?: string[]): GoalProgressRow[] {
    return this.data.goals
      .filter((g) => !connectionIds || connectionIds.includes(g.connectionId))
      .map((g) => {
        const withBalance = this.data.imports
          .filter(
            (i) => i.connectionId === g.connectionId && i.accountId === g.accountId && i.closingBalanceMinor !== undefined,
          )
          .sort((a, b) => b.statementDate.localeCompare(a.statementDate))[0];
        if (withBalance && withBalance.currency !== g.currency) {
          throw new FinanceError(
            "mixed_currency",
            `Goal "${g.name}" is in ${g.currency} but account ${g.accountId} reports ${withBalance.currency}.`,
          );
        }
        const saved = withBalance?.closingBalanceMinor ?? null;
        return {
          goalId: g.id,
          name: g.name,
          currency: g.currency,
          targetMinor: g.targetMinor,
          savedMinor: saved,
          remainingMinor: saved === null ? null : Math.max(0, g.targetMinor - saved),
          percent: saved === null || g.targetMinor <= 0 ? null : Math.min(100, Math.floor((saved * 100) / g.targetMinor)),
          statementDate: withBalance?.statementDate ?? "",
          importIds: withBalance ? [withBalance.id] : [],
        };
      });
  }

  /** Read-only admission: a connection never admits a payment, transfer, trade or any other write. */
  admitAction(connectionId: string, action: { kind: string; detail?: string }): ActionDecision {
    const connection = this.data.connections.find((c) => c.id === connectionId);
    if (!connection) return { admitted: false, reason: "No such connection; nothing is admitted." };
    if (READ_KINDS.has(action.kind)) return { admitted: true, reason: "Read-only analysis of imported statements." };
    return {
      admitted: false,
      reason: `"${action.kind}" is refused: connection "${connection.label}" is read-only and Orvlet has no payment, transfer or trade path.`,
    };
  }

  storedReports(): StoredReport[] {
    return this.data.reports.map((r) => ({ ...r }));
  }

  /** @internal used by FinanceSession (financeSession.ts). */
  async recordReport(report: StoredReport): Promise<void> {
    this.data.reports.push(report);
    await this.persist();
  }

  requireConnectionIds(ids: string[]): void {
    for (const id of ids) this.requireConnection(id);
  }

  allConnectionIds(): string[] {
    return this.data.connections.map((c) => c.id);
  }

  /** @internal */
  liveConnectionIds(requested: string[]): string[] {
    return requested.filter((id) => this.data.connections.some((c) => c.id === id));
  }
}
