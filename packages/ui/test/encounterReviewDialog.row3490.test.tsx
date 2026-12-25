// Row 3490: EncounterReviewDialog uses the accessible Radix Select instead of
// raw <select> controls for connector, checkpoint and review selection.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/encounterReviewDialog.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { EncounterReviewDialog } from "../src/encounter-review/EncounterReviewDialog.js";

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("row 3490: connector picker is a Radix Select, not a raw select", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const encounterReviewService = {
    listConnectors: async () => [{ id: "conn-1", title: "Synthetic FHIR", baseUrl: "http://localhost/fhir", enabled: true, addedAt: 1 }],
    listReviews: async () => ({ reviews: [], damaged: 0 }),
  };
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ encounterReviewService } as unknown as IServiceAccessor}>
          <EncounterReviewDialog target={{ workspacePath: "/p" }} onClose={() => {}} />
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
    const trigger = body.querySelector('[data-testid="encounter-pick-connector"]');
    assert.ok(trigger, "connector trigger present");
    assert.equal(trigger!.getAttribute("aria-label"), "Connector");
  } finally {
    await act(async () => root.unmount());
  }
});
