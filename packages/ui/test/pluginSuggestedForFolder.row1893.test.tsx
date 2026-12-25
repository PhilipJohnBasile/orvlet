// Settings → Plugins: plugins suggested for the current folder (specs/plugin-recommendations.md,
// "Suggested for this folder"; ledger row 1893).
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginSuggestedForFolder.row1893.test.tsx
// (the image imports are stubbed in this file, so a batch run needs no --import flag)
import { registerHooks } from "node:module";
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { orvletAvailablePluginSummarySchema, type OrvletAvailablePluginSummary } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { buildStoreItems } from "../src/settings/pluginStoreListing.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|webp|gif|svg|ico)(\?.*)?$/u.test(url)) return { format: "module", shortCircuit: true, source: 'export default "";' };
    return nextLoad(url, context);
  },
});
const { PluginStoreListView } = await import("../src/settings/PluginStoreListView.js");

function summary(name: string, extra: Partial<OrvletAvailablePluginSummary> = {}): OrvletAvailablePluginSummary {
  return { id: `${name}@mine`, name, marketplace: "mine", description: `${name} plugin`, installed: false, ...extra };
}

async function render(available: OrvletAvailablePluginSummary[], query = "") {
  const items = buildStoreItems({
    marketplaces: [{ id: "mine", name: "Mine", source: { source: "directory", path: "/p" }, pluginCount: available.length } as never],
    marketplaceAvailabilityKnown: true,
    availablePlugins: available,
    installedPlugins: [],
    plugins: [],
    restorableBuiltins: [],
  });
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const actions = { operationId: null, togglingPluginId: null, onOpenDetail: () => undefined } as never;
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
      <PluginStoreListView
        items={items}
        marketplaces={[]}
        actions={actions}
        loading={false}
        query={query}
        onQueryChange={() => undefined}
        segment="personal"
        onSegmentChange={() => undefined}
        onOpenManage={() => undefined}
      />
      </OrvletIntlProvider>,
    ),
  );
  return { container, root };
}

test("the protocol summary carries the reasons", () => {
  const parsed = orvletAvailablePluginSummarySchema.parse(summary("terraform-helper", { suggestedForFolder: ["has files matching **/*.tf"] }));
  assert.deepEqual(parsed.suggestedForFolder, ["has files matching **/*.tf"]);
  assert.equal(orvletAvailablePluginSummarySchema.safeParse(summary("x", { suggestedForFolder: Array.from({ length: 9 }, () => "r") })).success, false);
});

test("matching plugins are pinned above the catalog with their reasons and the folder label", async () => {
  const view = await render([
    summary("alpha"),
    summary("terraform-helper", { suggestedForFolder: ["has files matching **/*.tf", "the project runs terraform"] }),
  ]);
  try {
    const section = view.container.querySelector("[data-testid=plugin-store-suggested-for-folder]");
    assert.ok(section, "the suggestions are shown");
    assert.match(view.container.textContent ?? "", /Suggested for this folder/u);
    const suggested = [...view.container.querySelectorAll("[data-testid=plugin-store-suggested-item]")];
    assert.deepEqual(suggested.map((node) => node.getAttribute("data-plugin-id")), ["terraform-helper@mine"]);
    assert.match(suggested[0]!.textContent ?? "", /has files matching \*\*\/\*\.tf; the project runs terraform/u);
    // Pinned: the section comes before the catalog segments.
    const order = [...view.container.querySelectorAll("[data-testid=plugin-store-suggested-for-folder], [data-testid=plugin-store-segment-personal]")];
    assert.equal(order[0]?.getAttribute("data-testid"), "plugin-store-suggested-for-folder");
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("nothing is pinned without a match, and a search shows plain results", async () => {
  const none = await render([summary("alpha"), summary("beta")]);
  try {
    assert.equal(none.container.querySelector("[data-testid=plugin-store-suggested-for-folder]"), null);
    assert.doesNotMatch(none.container.textContent ?? "", /Suggested for this folder/u);
  } finally {
    await act(async () => none.root.unmount());
  }
  const searching = await render([summary("terraform-helper", { suggestedForFolder: ["has files matching **/*.tf"] })], "terraform");
  try {
    assert.equal(searching.container.querySelector("[data-testid=plugin-store-suggested-for-folder]"), null);
  } finally {
    await act(async () => searching.root.unmount());
  }
});
