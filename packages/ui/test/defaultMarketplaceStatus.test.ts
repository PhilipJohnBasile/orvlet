// specs/plugin-sources.md, "Default marketplaces": the status of each default source and the rule for which
// catalogs a visit fetches (none while Work offline is on, one attempt per visit).
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrvletPluginMarketplaceSummary } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { DefaultMarketplaceStatusPanel } from "../src/settings/DefaultMarketplaceStatusPanel.js";
import {
  defaultCatalogsToFetch,
  deriveDefaultMarketplaceStatuses,
} from "../src/settings/defaultMarketplaceStatus.js";

function marketplace(
  id: string,
  extra: Partial<OrvletPluginMarketplaceSummary> = {},
): OrvletPluginMarketplaceSummary {
  return {
    id,
    name: id,
    source: { source: "github", repo: `${id}/repo` },
    pluginCount: 0,
    isDefault: true,
    ...extra,
  };
}

const marketplaces = [
  marketplace("alpha"),
  marketplace("beta", { lastUpdated: "2026-11-09T00:00:00.000Z", pluginCount: 7 }),
  marketplace("gamma", {
    refreshFailure: { code: "marketplace_source_failed", failedAt: "2026-11-09T00:00:00.000Z", message: "HTTP 404" },
  }),
  marketplace("mine", { isDefault: undefined }),
];

test("statuses cover only defaults: not loaded, ready, failed with the reason, fetching", () => {
  const idle = deriveDefaultMarketplaceStatuses({ marketplaces, operationId: null, offline: false });
  assert.deepEqual(
    idle.map((status) => [status.id, status.state]),
    [
      ["alpha", "not-loaded"],
      ["beta", "ready"],
      ["gamma", "failed"],
    ],
  );
  assert.equal(idle[1]?.pluginCount, 7);
  assert.equal(idle[2]?.reason, "HTTP 404");
  const fetching = deriveDefaultMarketplaceStatuses({
    marketplaces,
    operationId: "marketplace:update:alpha",
    offline: false,
  });
  assert.equal(fetching[0]?.state, "fetching");
  assert.equal(fetching[1]?.state, "ready");
});

test("while Work offline is on an unloaded default is reported as not loaded, never as fetching", () => {
  const offline = deriveDefaultMarketplaceStatuses({
    marketplaces,
    operationId: "marketplace:update:__all__",
    offline: true,
  });
  assert.deepEqual(
    offline.map((status) => status.state),
    ["offline", "ready", "failed"],
  );
});

test("a visit fetches each unloaded default once, and nothing while offline", () => {
  const attempted = new Set<string>();
  assert.deepEqual(defaultCatalogsToFetch({ marketplaces, attempted, offline: false }), ["alpha", "gamma"]);
  attempted.add("alpha");
  assert.deepEqual(defaultCatalogsToFetch({ marketplaces, attempted, offline: false }), ["gamma"]);
  attempted.add("gamma");
  assert.deepEqual(defaultCatalogsToFetch({ marketplaces, attempted, offline: false }), []);
  assert.deepEqual(
    defaultCatalogsToFetch({ marketplaces, attempted: new Set(), offline: true }),
    [],
  );
});

test("the panel renders per-source status without any network request", () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("unexpected network request");
  }) as typeof fetch;
  try {
    const html = renderToStaticMarkup(
      createElement(
        OrvletIntlProvider,
        null,
        createElement(DefaultMarketplaceStatusPanel, { marketplaces, operationId: null, offline: false }),
      ),
    );
    assert.equal(fetches, 0);
    assert.match(html, /1 of 3 loaded/u);
    assert.match(html, /data-marketplace-id="alpha"[^>]*data-state="not-loaded"/u);
    assert.match(html, /Ready · 7 plugins/u);
    assert.match(html, /Failed: HTTP 404/u);
    const offlineHtml = renderToStaticMarkup(
      createElement(
        OrvletIntlProvider,
        null,
        createElement(DefaultMarketplaceStatusPanel, { marketplaces, operationId: null, offline: true }),
      ),
    );
    assert.match(offlineHtml, /Catalogs are not loaded while Work offline is on/u);
    assert.match(offlineHtml, /data-state="offline"/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
