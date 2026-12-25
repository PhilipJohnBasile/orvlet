// Row 2588 (specs/privacy-filter.md, "Regional presets"): the provider card offers a region picker,
// saves the chosen presets, shows what each preset masks with masked samples, and a hand-picked
// category switches back to a custom selection.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/privacyFilterRegions.row2588.test.tsx
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { resolvePrivacyFilterPolicy } from "@orvlet/provider";
import {
  ProviderPrivacyFilterSection,
  nextPrivacyFilterConfig,
} from "../src/settings/model-provider-section/ProviderPrivacyFilterSection.js";

const card = (privacyFilter: Record<string, unknown>) =>
  renderToStaticMarkup(
    <ProviderPrivacyFilterSection
      provider={{ providerId: "cloud", providerName: "Cloud", config: { api: { baseUrl: "https://api.example.com/v1", privacyFilter: { enabled: true, ...privacyFilter } } } } as never}
      onSave={async () => {}}
    />,
  );

test("the region picker is shown with every preset and no preset pressed by default", () => {
  const html = card({});
  for (const id of ["us", "eu", "uk", "ca", "au", "in", "br", "jp"]) {
    assert.match(html, new RegExp(`data-testid="model-provider-privacy-region-${id}"`, "u"), id);
  }
  assert.match(html, /Every built-in format/u);
  assert.doesNotMatch(html, /<button[^>]*aria-pressed="true"[^>]*data-testid="model-provider-privacy-region-uk"/u);
});

test("a chosen preset shows what it masks and its samples already masked", () => {
  const html = card({ regions: ["uk"] });
  assert.match(html, /<button[^>]*aria-pressed="true"[^>]*data-testid="model-provider-privacy-region-uk"/u);
  assert.match(html, /United Kingdom masks/u);
  assert.match(html, /UK National Insurance numbers/u);
  assert.match(html, /NI number \[UK_NINO_1\]/u, "the NI sample is shown masked");
  assert.match(html, /NHS number \[UK_NHS_1\]/u);
  assert.doesNotMatch(html, /AB 12 34 56 C/u, "the real sample value is not shown");
});

test("two presets show both previews and the policy is their union", () => {
  const html = card({ regions: ["in", "br"] });
  assert.match(html, /India masks/u);
  assert.match(html, /Brazil masks/u);
  const policy = resolvePrivacyFilterPolicy({
    baseUrl: "https://api.example.com/v1",
    privacyFilter: { enabled: true, regions: ["in", "br"] } as never,
  });
  assert.equal(policy.categories.includes("in_aadhaar"), true);
  assert.equal(policy.categories.includes("in_pan"), true);
  assert.equal(policy.categories.includes("br_cpf"), true);
  assert.equal(policy.categories.includes("uk_nino"), false);
  assert.equal(policy.categories.includes("email"), true);
});

test("regions are saved, and picking a category by hand clears them", () => {
  const saved = nextPrivacyFilterConfig({ enabled: true }, { regions: ["uk"], categories: null });
  assert.deepEqual(saved, { enabled: true, regions: ["uk"] });
  assert.equal(nextPrivacyFilterConfig(saved, { categories: ["email"], regions: null })?.regions, undefined);
  assert.equal(nextPrivacyFilterConfig({ enabled: true, regions: ["uk"] }, { regions: null })?.regions, undefined);
});
