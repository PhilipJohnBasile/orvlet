import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { OrvletAvailablePluginSummary, OrvletPluginMarketplaceSummary } from "@orvlet/shared";
import {
  recommendPlugins,
  isPluginRecommendationInventoryCurrent,
} from "../src/settings/pluginRecommendationRanking.js";

const source: OrvletPluginMarketplaceSummary = {
  id: "my-source",
  name: "My source",
  source: { source: "directory", path: "/chosen/plugins" },
  pluginCount: 4,
};
function plugin(
  name: string,
  description: string,
  overrides: Partial<OrvletAvailablePluginSummary> = {},
): OrvletAvailablePluginSummary {
  return {
    id: `${name}@my-source`,
    name,
    marketplace: "my-source",
    description,
    installed: false,
    ...overrides,
  };
}
const spreadsheet = plugin("spreadsheet-review", "Review spreadsheets and CSV reports", {
  license: "MIT",
  componentTypes: ["skill"],
});

test("task terms rank individual plugins deterministically with declared provenance, capabilities and licensing", () => {
  const availablePlugins = [
    plugin("zeta", "Review spreadsheets"),
    plugin("alpha", "Review spreadsheets"),
    spreadsheet,
    plugin("browser", "Browse sites"),
  ];
  const result = recommendPlugins({
    taskBrief: "Please help reviewing spreadsheets",
    marketplaces: [source],
    availablePlugins,
  });
  assert.deepEqual(
    result.recommendations.map((entry) => entry.id),
    [spreadsheet.id, "alpha@my-source", "zeta@my-source"],
  );
  assert.deepEqual(result.recommendations[0]?.matchedTerms, ["reviewing", "spreadsheets"]);
  assert.deepEqual(result.recommendations[0]?.componentTypes, ["skill"]);
  assert.equal(result.recommendations[0]?.license, "MIT");
  assert.equal(result.recommendations[0]?.provenance, "directory: /chosen/plugins");
  assert.equal(result.recommendations[1]?.license, null);
  assert.equal(result.truncated, false);
  assert.deepEqual(
    recommendPlugins({
      taskBrief: "please help me use a plugin",
      marketplaces: [source],
      availablePlugins,
    }).recommendations,
    [],
  );
  assert.deepEqual(
    recommendPlugins({ taskBrief: "photography", marketplaces: [source], availablePlugins })
      .recommendations,
    [],
  );
});

test("only current registered personal candidates qualify; installed, failed, removed and bundled entries cannot recommend", () => {
  const other = { ...source, id: "other", name: "Other source" };
  const availablePlugins = [
    spreadsheet,
    { ...spreadsheet, id: "spreadsheet-review@other", marketplace: "other" },
  ];
  const rank = (
    marketplaces: OrvletPluginMarketplaceSummary[],
    candidates = availablePlugins,
    installedPluginIds: string[] = [],
  ) =>
    recommendPlugins({
      taskBrief: "spreadsheets",
      marketplaces,
      availablePlugins: candidates,
      installedPluginIds,
    }).recommendations;
  assert.equal(rank([source, other]).length, 2);
  assert.deepEqual(
    rank([other]).map((entry) => entry.sourceId),
    ["other"],
  );
  assert.equal(rank([]).length, 0);
  assert.equal(rank([{ ...source, isOfficial: true }]).length, 0);
  assert.equal(
    rank(
      [{ ...source, id: "orvlet-plugins-official" }],
      [{ ...spreadsheet, marketplace: "orvlet-plugins-official" }],
    ).length,
    0,
  );
  assert.equal(
    rank([
      {
        ...source,
        refreshFailure: {
          code: "failed",
          message: "Unavailable",
          failedAt: new Date().toISOString(),
        },
      },
    ]).length,
    0,
  );
  assert.equal(rank([source], [{ ...spreadsheet, installed: true }]).length, 0);
  assert.equal(rank([source], availablePlugins, [spreadsheet.id]).length, 0);
});

test("matching and display inputs are bounded, control-free, credential-free and deterministic", () => {
  const long = plugin("spreadsheet\u001b-review", "spreadsheet ".repeat(10_000), {
    license: "MIT\u202e\n",
    componentTypes: ["skill", "skill", "unknown"],
  });
  const privateSource = {
    ...source,
    source: {
      source: "url",
      url: "https://user:password@example.test/catalog?token=secret#fragment",
      headers: { Authorization: "private" },
    },
  };
  const result = recommendPlugins({
    taskBrief: "spreadsheets",
    marketplaces: [privateSource],
    availablePlugins: Array.from({ length: 2_100 }, (_, i) => ({
      ...long,
      id: `spreadsheet-${i}@my-source`,
    })),
  });
  assert.equal(result.recommendations.length, 6);
  assert.equal(result.truncated, true);
  const entry = result.recommendations[0]!;
  assert.equal(entry.license, "MIT");
  assert.equal(entry.provenance, "url: https://example.test/catalog");
  assert.equal(entry.description.length, 320);
  assert.deepEqual(entry.componentTypes, ["skill"]);
  assert.doesNotMatch(JSON.stringify(entry), /password|private|secret|\\u001b|\\u202e/);
  assert.equal(
    recommendPlugins({
      taskBrief: `${" ".repeat(2_000)}spreadsheets`,
      marketplaces: [source],
      availablePlugins: [spreadsheet],
    }).recommendations.length,
    0,
  );
  assert.equal(
    recommendPlugins({
      taskBrief: "spreadsheets",
      marketplaces: Array.from({ length: 257 }, (_, i) => ({ ...source, id: `source-${i}` })),
      availablePlugins: [{ ...spreadsheet, marketplace: "source-256" }],
    }).recommendations.length,
    0,
  );
});

test("current inventory gate preserves remote identity, user scope and unknown/pending failure boundaries", () => {
  const ready = {
    workspacePath: "/same",
    workspaceIdentity: " host-a ",
    loadedWorkspacePath: "/same",
    loadedWorkspaceIdentity: "host-a",
    configScope: "user",
    marketplaceAvailabilityKnown: true,
    loading: false,
    operationId: null,
  };
  assert.equal(isPluginRecommendationInventoryCurrent(ready), true);
  for (const override of [
    { loadedWorkspaceIdentity: "host-b" },
    { workspaceIdentity: null },
    { workspacePath: "/other" },
    { workspacePath: null },
    { configScope: "workspace" },
    { marketplaceAvailabilityKnown: false },
    { loading: true },
    { operationId: "marketplace:remove:my-source" },
  ])
    assert.equal(
      isPluginRecommendationInventoryCurrent({ ...ready, ...override }),
      false,
      JSON.stringify(override),
    );
  assert.equal(
    isPluginRecommendationInventoryCurrent({
      ...ready,
      workspaceIdentity: " ",
      loadedWorkspaceIdentity: null,
    }),
    true,
  );
});

test("rendered recommendations use local input only; review is explicit, removal clears actions and a new workspace clears the brief", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const names = [
    "window",
    "document",
    "navigator",
    "HTMLElement",
    "HTMLTextAreaElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ];
  const prior = new Map(
    names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]),
  );
  const oldFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches++;
    throw new Error("Unexpected network");
  }) as typeof fetch;
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : (dom.window as unknown as Record<string, unknown>)[name],
    });
  const { createRoot } = await import("react-dom/client");
  const { PluginRecommendations } = await import("../src/settings/PluginRecommendations.js");
  const root = createRoot(dom.window.document.getElementById("root")!);
  const reviewed: string[] = [];
  let marketplaces = [source],
    ready = true,
    key = "host-a";
  const render = () =>
    root.render(
      createElement(PluginRecommendations, {
        key,
        ready,
        marketplaces,
        availablePlugins: [spreadsheet],
        installedPluginIds: [],
        onReview: (id) => reviewed.push(id),
      }),
    );
  const setBrief = async (text: string) =>
    act(async () => {
      const input = dom.window.document.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(
        input,
        text,
      );
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  try {
    await act(async () => render());
    await setBrief("review spreadsheets");
    assert.equal(
      dom.window.document.querySelectorAll('[data-testid="plugin-recommendation"]').length,
      1,
    );
    assert.match(dom.window.document.body.textContent!, /Metadata matches: review, spreadsheets/);
    assert.match(dom.window.document.body.textContent!, /Declared license: MIT/);
    assert.equal(fetches, 0);
    assert.deepEqual(reviewed, []);
    assert.equal(dom.window.localStorage.length, 0);
    await act(async () =>
      (dom.window.document.querySelector("button") as HTMLButtonElement).click(),
    );
    assert.deepEqual(reviewed, [spreadsheet.id]);
    ready = false;
    await act(async () => render());
    assert.equal(dom.window.document.querySelectorAll("button").length, 0);
    ready = true;
    marketplaces = [];
    await act(async () => render());
    assert.equal(dom.window.document.querySelectorAll("button").length, 0);
    assert.match(dom.window.document.body.textContent!, /No matching plugins/);
    marketplaces = [source];
    key = "host-b";
    await act(async () => render());
    assert.equal(dom.window.document.querySelector("textarea")!.value, "");
    assert.equal(fetches, 0);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    globalThis.fetch = oldFetch;
    for (const name of names) {
      const descriptor = prior.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});
