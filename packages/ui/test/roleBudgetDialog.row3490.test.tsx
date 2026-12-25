// Row 3490: RoleBudgetDialog uses the accessible Radix Select instead of raw
// <select> controls for person, grant and budget selection.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/roleBudgetDialog.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { RoleBudgetDialog } from "../src/role-budget/RoleBudgetDialog.js";

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("row 3490: person picker is a Radix Select, not a raw select", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const roleBudgetService = {
    getReview: async () => ({
      ownerId: "person-1",
      people: [
        { id: "person-1", name: "Owner", isOwner: true, groups: [], permissions: [], mayStartRuns: true, remaining: [] },
        { id: "person-2", name: "Member", isOwner: false, groups: [], permissions: [], mayStartRuns: false, remaining: [] },
      ],
      groups: [],
      grants: [],
      budgets: [],
      requests: [],
      reservations: [],
      audit: [],
      runReservation: 1000,
      journalPath: "/tmp/journal",
    }),
  };
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ roleBudgetService } as unknown as IServiceAccessor}>
          <RoleBudgetDialog onClose={() => {}} />
        </ServiceProvider>,
      ),
    );
    await settle();
    await settle();
    const body = testDom.window.document.body;
    // Radix renders one hidden, aria-hidden native select per Select as an
    // accessibility fallback; no user-facing raw <select> may remain.
    const visibleSelects = [...body.querySelectorAll("select")].filter((el) => el.getAttribute("aria-hidden") !== "true");
    assert.equal(visibleSelects.length, 0);
    const trigger = body.querySelector('[data-testid="role-budget-group-person"]');
    assert.ok(trigger, "group person trigger present");
    assert.equal(trigger!.getAttribute("aria-label"), "Person");
  } finally {
    await act(async () => root.unmount());
  }
});
