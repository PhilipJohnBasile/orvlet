// Row 3490: CareerWorkspaceDialog uses the accessible Radix Select instead of
// raw <select> controls for listing, criterion, source, member, evidence,
// decision and draft selection.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/careerWorkspaceDialog.row3490.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { CareerWorkspaceDialog } from "../src/career/CareerWorkspaceDialog.js";

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("row 3490: role picker is a Radix Select, not a raw select", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const careerService = {
    listWorkspaces: async () => ({ workspaces: [], damaged: 0 }),
    connectorAvailability: async () => null,
  };
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ careerService } as unknown as IServiceAccessor}>
          <CareerWorkspaceDialog target={{ workspacePath: "/p" }} onClose={() => {}} />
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
    const trigger = body.querySelector('[aria-label="Role"]');
    assert.ok(trigger, "role trigger present");
  } finally {
    await act(async () => root.unmount());
  }
});
