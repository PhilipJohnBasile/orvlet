// Run with: pnpm exec tsx --test tests/curated-starter-listings.row1612.test.ts
// Row 1612 (specs/cross-editor-compatibility.md, "Curated starter listings"): the dated starter
// picks are pinned, license-checked against the allowlist, come only from the two open registries,
// and appear in the starter catalog without any network access.
import assert from "node:assert/strict";
import test from "node:test";
import { listBundledStarterCatalog } from "../packages/shared/src/cross-editor-catalog.ts";
import {
  CURATED_LISTINGS_SNAPSHOT_DATE,
  CURATED_STARTER_LISTINGS,
  isCuratedListingLicenseAllowed,
} from "../packages/shared/src/curated-starter-listings.ts";

test("every curated listing is pinned, from an open registry, with an allowlisted license and evidence", () => {
  assert.match(CURATED_LISTINGS_SNAPSHOT_DATE, /^\d{4}-\d{2}-\d{2}$/u);
  assert.ok(CURATED_STARTER_LISTINGS.length >= 12);
  const ids = new Set<string>();
  for (const listing of CURATED_STARTER_LISTINGS) {
    assert.ok(!ids.has(listing.id), `unique id ${listing.id}`);
    ids.add(listing.id);
    assert.match(listing.version, /^\d+\.\d+\.\d+$/u, `${listing.id} pins an exact version`);
    assert.ok(isCuratedListingLicenseAllowed(listing.license), `${listing.id} license ${listing.license}`);
    const evidence = new URL(listing.licenseEvidence);
    assert.equal(evidence.protocol, "https:");
    assert.ok(["registry.npmjs.org", "pypi.org", "open-vsx.org"].includes(evidence.hostname), `${listing.id} evidence host`);
    if (listing.registry === "mcp-registry") {
      assert.ok(listing.package, "an MCP listing names its package");
      assert.ok(listing.licenseEvidence.includes(listing.version), "the license was read for this exact version");
      assert.match(listing.installVia, /^Settings → MCP → Add server/u);
      assert.ok(listing.installVia.includes(listing.version), "the install command pins the version");
    } else {
      assert.equal(listing.registry, "open-vsx");
      assert.match(listing.identifier, /^[\w-]+\.[\w.-]+$/u);
    }
    assert.doesNotMatch(listing.licenseEvidence, /visualstudio\.com|marketplace\.visualstudio/u, "no vendor marketplace");
  }
});

test("the license allowlist refuses non-SPDX, copyleft and empty licenses", () => {
  assert.equal(isCuratedListingLicenseAllowed("MIT"), true);
  assert.equal(isCuratedListingLicenseAllowed("(MIT OR Apache-2.0)"), true);
  assert.equal(isCuratedListingLicenseAllowed("SEE LICENSE IN LICENSE.md"), false);
  assert.equal(isCuratedListingLicenseAllowed("GPL-3.0-only"), false);
  assert.equal(isCuratedListingLicenseAllowed("MIT AND GPL-2.0"), false);
  assert.equal(isCuratedListingLicenseAllowed(""), false);
});

test("the starter catalog lists them as not loaded, with source, license and permissions, without fetch", () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("network used");
  }) as typeof fetch;
  try {
    const curated = listBundledStarterCatalog().filter((entry) => entry.kind === "curated-listing");
    assert.equal(curated.length, CURATED_STARTER_LISTINGS.length);
    for (const entry of curated) {
      assert.match(entry.source, /^(MCP Registry|Open VSX) — /u);
      assert.match(entry.license, new RegExp(`declared by the registry for this version on ${CURATED_LISTINGS_SNAPSHOT_DATE}`, "u"));
      assert.ok(entry.permissions.length > 10);
      assert.match(entry.detail, /Install: /u);
    }
    assert.ok(curated.some((entry) => entry.source.includes("io.github.microsoft/playwright-mcp")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
