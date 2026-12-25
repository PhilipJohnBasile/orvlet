// Row 3490: FinanceDashboardDialog uses the accessible Radix Select instead
// of raw <select> controls for statement, goal and report-scope connections.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/financeDashboard.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { FinanceOverview, IServiceAccessor } from "@orvlet/services";
import { FinanceDashboardDialog } from "../src/finance/FinanceDashboardDialog.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("row 3490: connection pickers are Radix Selects, not raw selects", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let overview: FinanceOverview = { connections: [], imports: [], goals: [], storedReportCount: 0 };
  const financeService = {
    getOverview: async () => overview,
    connect: async ({ label }: { label: string }) => {
      overview = { ...overview, connections: [{ id: "c1", label, access: "read-only" as const, connectedAt: "2026-10-18T00:00:00Z" }] };
      return overview;
    },
  };
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ financeService } as unknown as IServiceAccessor}>
          <FinanceDashboardDialog target={{ workspacePath: "/p" }} onClose={() => {}} />
        </ServiceProvider>,
      ),
    );
    await settle();
    const body = testDom.window.document.body;
    const input = body.querySelector<HTMLInputElement>('[data-testid="finance-connection-label"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "Bank");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await settle();
    const connect = [...body.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Add connection")!;
    await act(async () => connect.click());
    await settle();
    // Radix renders one hidden, aria-hidden native select per Select as an
    // accessibility fallback; no user-facing raw <select> may remain.
    const visibleSelects = [...body.querySelectorAll("select")].filter((el) => el.getAttribute("aria-hidden") !== "true");
    assert.equal(visibleSelects.length, 0);
    assert.ok(body.querySelector('[aria-label="Connection for the statement"]'), "statement trigger present");
    assert.ok(body.querySelector('[aria-label="Connection for the goal"]'), "goal trigger present");
    assert.ok(body.querySelector('[aria-label="Report scope"]'), "scope trigger present");
  } finally {
    await act(async () => root.unmount());
  }
});
