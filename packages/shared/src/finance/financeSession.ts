// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Working sessions over the finance workspace (specs/personal-finance-workspace.md): a normal session
// stores each report it produces; a temporary session stores nothing and refuses calls once closed.
import { randomUUID } from "node:crypto";
import { analyzeSpending, detectSubscriptions, formatMinor, upcomingPayments } from "./financeAnalysis.js";
import { FinanceError, isIsoDate, type FinanceDate, type Provenance } from "./financeModel.js";
import type { FinanceReport, FinanceWorkspace, StoredReport } from "./financeWorkspace.js";

export function renderReportText(report: FinanceReport): string {
  const lines: string[] = [];
  const src = (p: Provenance) => `statement ${p.statementDate || "unknown"}, ${p.currency}`;
  if (report.kind === "spending") {
    for (const r of report.rows) {
      lines.push(`Spending (${src(r)}): spent ${formatMinor(r.totalSpentMinor, r.currency)}, income ${formatMinor(r.totalIncomeMinor, r.currency)}.`);
      for (const c of r.byCategory) lines.push(`  ${c.category}: ${formatMinor(c.spentMinor, r.currency)} (${c.transactionCount})`);
    }
  } else if (report.kind === "subscriptions") {
    for (const r of report.rows) {
      lines.push(`Subscription ${r.merchant}: ${formatMinor(r.amountMinor, r.currency)} ${r.cadence}, last ${r.lastPaidDate}, next ${r.nextExpectedDate} (${src(r)}).`);
    }
  } else if (report.kind === "upcoming") {
    for (const r of report.rows) {
      lines.push(`Expected ${r.expectedDate}: ${r.merchant} ${formatMinor(r.amountMinor, r.currency)} (projection from ${src(r)}).`);
    }
  } else {
    for (const r of report.rows) {
      lines.push(
        r.savedMinor === null
          ? `Goal ${r.name}: target ${formatMinor(r.targetMinor, r.currency)}, no closing balance imported yet.`
          : `Goal ${r.name}: ${formatMinor(r.savedMinor, r.currency)} of ${formatMinor(r.targetMinor, r.currency)} (${r.percent}%, ${src(r)}).`,
      );
    }
  }
  return lines.join("\n");
}

export function openFinanceSession(
  workspace: FinanceWorkspace,
  options: { temporary: boolean; connectionIds?: string[] },
): FinanceSession {
  const ids = options.connectionIds ?? workspace.allConnectionIds();
  workspace.requireConnectionIds(ids);
  return new FinanceSession(workspace, options.temporary, ids);
}

export class FinanceSession {
  private closed = false;

  constructor(
    private readonly workspace: FinanceWorkspace,
    readonly temporary: boolean,
    private readonly requestedConnectionIds: string[],
  ) {}

  private ids(): string[] {
    if (this.closed) throw new FinanceError("closed_session", "This finance session is closed.");
    // Disconnected sources fall out immediately: a session never reuses data of a removed connection.
    return this.workspace.liveConnectionIds(this.requestedConnectionIds);
  }

  close(): void {
    this.closed = true;
  }

  private async emit(report: FinanceReport, ids: string[]): Promise<{ report: FinanceReport; text: string }> {
    const text = renderReportText(report);
    if (!this.temporary && ids.length > 0) {
      await this.workspace.recordReport({
        id: `rep-${randomUUID()}`,
        createdAt: new Date().toISOString(),
        connectionIds: ids,
        report,
        text,
      });
    }
    return { report, text };
  }

  async spending(range: { from?: FinanceDate; to?: FinanceDate } = {}) {
    const ids = this.ids();
    return this.emit({ kind: "spending", rows: analyzeSpending(this.workspace.transactions(ids), range) }, ids);
  }

  async subscriptions() {
    const ids = this.ids();
    return this.emit({ kind: "subscriptions", rows: detectSubscriptions(this.workspace.transactions(ids)) }, ids);
  }

  async upcoming(horizonDays = 35, asOf?: FinanceDate) {
    const ids = this.ids();
    if (asOf !== undefined && !isIsoDate(asOf)) throw new FinanceError("invalid_input", `asOf "${asOf}" is not an ISO date.`);
    const txs = this.workspace.transactions(ids);
    const asOfByCurrency: Record<string, FinanceDate> = {};
    for (const t of txs) {
      const current = asOfByCurrency[t.currency];
      const value = asOf ?? t.statementDate;
      if (!current || value > current) asOfByCurrency[t.currency] = value;
    }
    return this.emit({ kind: "upcoming", rows: upcomingPayments(detectSubscriptions(txs), asOfByCurrency, horizonDays) }, ids);
  }

  async goals() {
    const ids = this.ids();
    return this.emit({ kind: "goals", rows: this.workspace.goalProgress(ids) }, ids);
  }

  /** Prior reports of this workspace that still rest on connected sources. Empty for a temporary session. */
  recall(): StoredReport[] {
    const ids = this.ids();
    if (this.temporary) return [];
    return this.workspace.storedReports().filter((r) => r.connectionIds.every((id) => ids.includes(id)));
  }

  /** Optional-summary input: report text only, with its statement date and currency; no raw ledger. */
  summaryPrompt(result: { text: string }): string {
    this.ids();
    return `Summarize these figures for the user in plain English. Keep every statement date and currency exactly as given and do not add figures.\n\n${result.text}`;
  }
}
