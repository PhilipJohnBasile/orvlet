// Run with: pnpm exec tsx --test packages/ui/test/providerEndpointCanarySection-row1546.test.tsx
// Ledger row 1546, specs/ollama-endpoint-pools.md "Circuit and canary": the provider card shows the
// canary's record and circuit from the Host, recommends a rollback after a failure, and changes the
// configuration only when the user presses Roll back (member removed) or Keep (canary ended).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  ProviderEndpointCanarySection,
  describeCanary,
  keptPool,
  rolledBackPool,
  withCanary,
  type EndpointPoolConfig,
} from "../src/settings/model-provider-section/ProviderEndpointCanarySection.js";

const POOL: EndpointPoolConfig = { providerIds: ["studio", "mini"], canary: { providerId: "mini", percent: 10 } };
const FAILED_CANARY = {
  endpointId: "mini",
  baseUrl: "http://192.168.1.50:8080/v1",
  percent: 10,
  admitted: 4,
  succeeded: 2,
  failed: 1,
  partialStreamFailures: 1,
  cancelled: 0,
  circuit: "open" as const,
  rollbackRecommended: true,
};

test("pure pool edits: roll back removes the member, keep ends the canary, choosing sets member and share", () => {
  assert.deepEqual(rolledBackPool(POOL), { providerIds: ["studio"] });
  assert.equal(rolledBackPool({ providerIds: ["mini"], canary: { providerId: "mini", percent: 5 } }), null);
  assert.deepEqual(keptPool(POOL), { providerIds: ["studio", "mini"] });
  assert.deepEqual(withCanary({ providerIds: ["studio", "mini"] }, "studio", 25), { providerIds: ["studio", "mini"], canary: { providerId: "studio", percent: 25 } });
  assert.deepEqual(withCanary(POOL, "none", 25), { providerIds: ["studio", "mini"] });
  assert.equal(
    describeCanary(FAILED_CANARY, "Mac mini"),
    "Mac mini at http://192.168.1.50:8080/v1 received 4 requests: 2 succeeded, 2 failed (1 cut off after output began), 0 cancelled. Circuit: paused after a failure.",
  );
});

test("the card shows the Host's record, recommends a rollback, and saves only on the user's choice", async () => {
  const saved: Array<EndpointPoolConfig | null> = [];
  let statusCalls = 0;
  const services = {
    providerSettingsService: {
      getEndpointPoolStatus: async (providerId: string) => {
        statusCalls += 1;
        assert.equal(providerId, "laptop");
        return { providerId, endpoints: [], canary: FAILED_CANARY };
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <ProviderEndpointCanarySection
            providerId="laptop"
            pool={POOL}
            memberNames={{ studio: "Mac Studio", mini: "Mac mini" }}
            onSave={async (pool) => { saved.push(pool); }}
          />
        </ServiceProvider>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    const text = container.textContent ?? "";
    assert.match(text, /Mac mini at http:\/\/192\.168\.1\.50:8080\/v1 received 4 requests/u);
    assert.match(text, /This canary failed\. Review its failures, then roll it back or keep it\./u);
    assert.deepEqual(saved, [], "nothing is changed without the user");
    assert.equal(statusCalls, 1);

    const buttons = [...container.querySelectorAll("button")];
    const rollBack = buttons.find((button) => /Roll back: remove Mac mini from the pool/u.test(button.textContent ?? ""))!;
    await act(async () => { rollBack.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(saved, [{ providerIds: ["studio"] }]);
    const keep = [...container.querySelectorAll("button")].find((button) => /Keep as a pool endpoint/u.test(button.textContent ?? ""))!;
    await act(async () => { keep.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
    assert.deepEqual(saved.at(-1), { providerIds: ["studio", "mini"] });
    const refresh = [...container.querySelectorAll("button")].find((button) => button.textContent === "Refresh")!;
    await act(async () => { refresh.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })); });
    assert.equal(statusCalls, 2, "Refresh reads the Host again");
  } finally {
    await act(async () => root.unmount());
  }
});
