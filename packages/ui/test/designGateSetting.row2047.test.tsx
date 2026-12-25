// Settings → Agent behavior → Design gate (row 2047) in jsdom: on by default, saved through the Host service.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/designGateSetting.row2047.test.tsx
import { testDom } from "./domGlobals.js";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
const { DesignGateSetting } = await import("../src/settings/agent-behavior/DesignGateSetting.js");
const doc = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

test("the switch shows the gate on by default and saves an explicit off", async () => {
  const saves: boolean[] = [];
  let enabled = true;
  const services = {
    agentCustomizationService: {
      getDesignGate: async () => ({ enabled, invalid: false }),
      saveDesignGate: async (params: { enabled: boolean }) => {
        saves.push(params.enabled);
        enabled = params.enabled;
        return { enabled, invalid: false };
      },
    },
  } as never;
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <ServiceProvider services={services}>
            <DesignGateSetting />
          </ServiceProvider>
        </OrvletIntlProvider>,
      ),
    );
    await flush();
    const toggle = doc.querySelector<HTMLElement>("[data-testid='design-gate-switch']")!;
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-checked"), "true", "on by default");
    await act(async () => toggle.click());
    await flush();
    assert.deepEqual(saves, [false]);
    assert.equal(doc.querySelector("[data-testid='design-gate-switch']")!.getAttribute("aria-checked"), "false");
    assert.match(doc.body.textContent ?? "", /edits no source until you accept it/);
  } finally {
    await act(async () => root.unmount());
  }
});
