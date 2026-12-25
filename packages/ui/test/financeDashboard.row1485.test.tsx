// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Finance dashboard (specs/personal-finance-workspace.md, "Desktop dashboard", row 1485).
// Run with: cd packages/ui && pnpm exec tsx --test test/financeDashboard.row1485.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { FinanceOverview, FinanceReportInput, FinanceReportResult, IServiceAccessor } from "@orvlet/services";
import { FinanceDashboardDialog, financeReportRows } from "../src/finance/FinanceDashboardDialog.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { addSuggestedTaskStartListener, type SuggestedTaskStartRequest } from "../src/lib/suggestedTaskStart.js";

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

const SPENDING: FinanceReportResult = {
  report: {
    kind: "spending",
    rows: [
      { currency: "USD", statementDate: "2026-09-30", importIds: ["i1"], totalSpentMinor: 12345, totalIncomeMinor: 250000, byCategory: [{ category: "groceries", spentMinor: 5420, transactionCount: 1 }], excludedInternalTransfers: 0 },
      { currency: "EUR", statementDate: "2026-09-04", importIds: ["i2"], totalSpentMinor: 21850, totalIncomeMinor: 0, byCategory: [], excludedInternalTransfers: 0 },
    ],
  },
  text: "Spending (statement 2026-09-30, USD): spent 123.45 USD, income 2500.00 USD.",
  temporary: true,
  summaryPrompt: "Summarize these figures… Spending (statement 2026-09-30, USD)",
};

test("every report row names its currency and statement date; currencies are never merged", () => {
  const rows = financeReportRows(SPENDING);
  assert.deepEqual(rows.map((row) => row.cells[3]), ["2026-09-30 · USD", "2026-09-30 · USD", "2026-09-04 · EUR"]);
  assert.equal(rows[0]!.cells[1], "123.45 USD");
  assert.equal(rows[2]!.cells[1], "218.50 EUR");
  const goals = financeReportRows({
    ...SPENDING,
    report: { kind: "goals", rows: [{ goalId: "g", name: "Holiday", currency: "USD", statementDate: "", importIds: [], targetMinor: 100000, savedMinor: null, remainingMinor: null, percent: null }] },
  });
  assert.equal(goals[0]!.cells[1], "no closing balance yet");
  assert.equal(goals[0]!.cells[3], "unknown · USD");
});

test("the dashboard connects, runs a temporary report and summarizes only in a temporary chat", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let overview: FinanceOverview = { connections: [], imports: [], goals: [], storedReportCount: 0 };
  const reports: FinanceReportInput[] = [];
  const financeService = {
    getOverview: async () => overview,
    connect: async ({ label }: { label: string }) => {
      overview = { ...overview, connections: [{ id: "c1", label, access: "read-only" as const, connectedAt: "2026-10-18T00:00:00Z" }] };
      return overview;
    },
    report: async (input: FinanceReportInput) => {
      reports.push(input);
      return SPENDING;
    },
  };
  const started: SuggestedTaskStartRequest[] = [];
  const remove = addSuggestedTaskStartListener((request) => {
    started.push(request);
  });
  let closed = false;
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ financeService } as unknown as IServiceAccessor}>
          <FinanceDashboardDialog target={{ workspacePath: "/p" }} onClose={() => (closed = true)} />
        </ServiceProvider>,
      ),
    );
    await settle();
    const body = testDom.window.document.body;
    assert.ok(body.querySelector('[data-testid="finance-no-connections"]'));
    const labels = [...body.querySelectorAll("button")].map((button) => button.textContent ?? "");
    assert.equal(labels.some((label) => /\b(pay|transfer|trade|send money)\b/iu.test(label)), false, "no money-moving control");

    const input = body.querySelector<HTMLInputElement>('[data-testid="finance-connection-label"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "Checking");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => body.querySelector<HTMLButtonElement>('[data-testid="finance-connect"]')!.click());
    await settle();
    assert.equal(body.querySelectorAll('[data-testid="finance-connection"]').length, 1);
    assert.match(body.querySelector('[data-testid="finance-connection"]')!.textContent!, /read-only/u);
    assert.equal(body.querySelector<HTMLInputElement>('[data-testid="finance-temporary"]')!.checked, true, "temporary is the default");

    await act(async () => body.querySelector<HTMLButtonElement>('[data-testid="finance-run-report"]')!.click());
    await settle();
    assert.deepEqual(reports, [{ kind: "spending", temporary: true }]);
    assert.equal(body.querySelectorAll('[data-testid="finance-report-row"]').length, 3);
    assert.match(body.querySelector('[data-testid="finance-report-storage"]')!.textContent!, /nothing was stored/u);

    await act(async () => body.querySelector<HTMLButtonElement>('[data-testid="finance-summarize"]')!.click());
    await settle();
    assert.equal(started.length, 1);
    assert.equal(started[0]!.temporary, true);
    assert.equal(started[0]!.prompt, SPENDING.summaryPrompt);
    assert.equal(started[0]!.workspacePath, "/p");
    assert.equal(closed, true);
  } finally {
    remove();
    await act(async () => root.unmount());
  }
});
