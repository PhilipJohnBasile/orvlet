import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  listSuggestedPluginMarketplaces,
  type OrvletPluginMarketplaceSummary,
} from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SuggestedPluginSources } from "../src/settings/SuggestedPluginSources.js";

function render(marketplaces: OrvletPluginMarketplaceSummary[], operationId: string | null = null) {
  const added: string[] = [];
  const html = renderToStaticMarkup(
    createElement(
      OrvletIntlProvider,
      null,
      createElement(SuggestedPluginSources, {
        marketplaces,
        operationId,
        onAdd: (source: string) => added.push(source),
      }),
    ),
  );
  return { added, html };
}

test("suggested sources render without network access or adding anything", () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("unexpected network request");
  }) as typeof fetch;
  try {
    const { added, html } = render([]);
    assert.equal(fetches, 0);
    assert.deepEqual(added, []);
    assert.match(html, /Suggested sources/u);
    assert.match(html, /not reviewed by Orvlet/u);
    const marketplaces = listSuggestedPluginMarketplaces();
    assert.equal(
      html.match(/data-testid="plugin-suggested-source-add"/gu)?.length,
      marketplaces.length,
    );
    assert.equal(html.includes('data-testid="plugin-suggested-source-added"'), false);
    for (const entry of marketplaces) {
      assert.ok(html.includes(`data-suggested-source-id="${entry.id}"`), entry.id);
      assert.ok(html.includes(entry.license.replaceAll("'", "&#x27;")), entry.id);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a registered suggested source shows Added and an add in progress disables the others", () => {
  const registered: OrvletPluginMarketplaceSummary = {
    id: "anthropic-agent-skills",
    name: "anthropic-agent-skills",
    source: { source: "github", repo: "anthropics/skills" },
    pluginCount: 5,
  };
  const { html } = render([registered], "marketplace:add:huggingface/skills");
  assert.match(
    html,
    /data-testid="plugin-suggested-source-added" data-suggested-source-id="anthropic-agent-skills"/u,
  );
  assert.equal(html.match(/data-testid="plugin-suggested-source-added"/gu)?.length, 1);
  assert.doesNotMatch(
    html,
    /data-testid="plugin-suggested-source-add" data-suggested-source-id="anthropic-agent-skills"/u,
  );
  // Every remaining Add button is disabled while one add runs.
  const addButtons =
    html.match(/<button[^>]*data-testid="plugin-suggested-source-add"[^>]*>/gu) ?? [];
  assert.ok(addButtons.length > 0);
  for (const button of addButtons) assert.match(button, /disabled=""/u);
});
