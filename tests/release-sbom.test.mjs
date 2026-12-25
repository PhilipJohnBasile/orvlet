// Run with: node --test tests/release-sbom.test.mjs
// specs/release-provenance-sbom.md: the SBOM is a deterministic CycloneDX
// transform of the verified inventory; notice hashes stay properties, never
// artifact hashes; malformed inventory entries are refused, not skipped.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildSbom, serializeSbom } from "../scripts/generate-sbom.mjs";

const rootManifest = { name: "orvlet", version: "2026.10.17" };
const inventory = {
  scope: "Production dependency union across workspace distributions; not a per-installer SBOM.",
  reviewRequired: [{ id: "x", reason: "needs review" }],
  packages: [
    {
      name: "zod",
      version: "4.1.0",
      license: "MIT",
      repository: "https://github.com/colinhacks/zod",
      notices: [{ member: "LICENSE", sha256: "a".repeat(64) }],
    },
    { name: "@ai-sdk/anthropic", version: "3.0.81", license: "Apache-2.0", notices: [] },
  ],
};

test("the SBOM is deterministic CycloneDX with sorted components", () => {
  assert.equal(serializeSbom(inventory, rootManifest), serializeSbom(inventory, rootManifest));
  const sbom = buildSbom(inventory, rootManifest);
  assert.equal(sbom.bomFormat, "CycloneDX");
  assert.equal(sbom.specVersion, "1.5");
  assert.deepEqual(
    sbom.components.map((component) => component.name),
    ["@ai-sdk/anthropic", "zod"],
  );
  assert.equal(sbom.metadata.component.purl, "pkg:npm/orvlet@2026.10.17");
  assert.equal(sbom.components[0].purl, "pkg:npm/%40ai-sdk/anthropic@3.0.81");
  assert.equal(sbom.components[1].purl, "pkg:npm/zod@4.1.0");
});

test("license and repository carry through; notice hashes are properties, never hashes", () => {
  const zod = buildSbom(inventory, rootManifest).components.find((c) => c.name === "zod");
  assert.deepEqual(zod.licenses, [{ license: { id: "MIT" } }]);
  assert.deepEqual(zod.externalReferences, [{ type: "vcs", url: "https://github.com/colinhacks/zod" }]);
  assert.equal(zod.hashes, undefined);
  assert.deepEqual(zod.properties, [{ name: "orvlet:notice-sha256:LICENSE", value: "a".repeat(64) }]);
});

test("scope and unresolved-record count stay visible", () => {
  const properties = Object.fromEntries(
    buildSbom(inventory, rootManifest).metadata.properties.map((p) => [p.name, p.value]),
  );
  assert.match(properties["orvlet:sbom-scope"], /not a per-installer SBOM/u);
  assert.equal(properties["orvlet:review-required-records"], "1");
});

test("malformed inventory entries are refused instead of skipped", () => {
  assert.throws(() => buildSbom({ packages: [{ version: "1.0.0" }] }, rootManifest), /without name or version/u);
  assert.throws(() => buildSbom({}, rootManifest), /packages must be an array/u);
  assert.throws(() => buildSbom(inventory, {}), /name and version/u);
});

test("the checked-in inventory produces a complete SBOM", () => {
  const real = JSON.parse(readFileSync(new URL("../third-party/inventory.json", import.meta.url), "utf8"));
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const sbom = buildSbom(real, manifest);
  assert.equal(sbom.components.length, real.packages.length);
  assert.ok(sbom.components.length > 0);
  for (const component of sbom.components) {
    assert.ok(component.purl.startsWith("pkg:npm/"), component.name);
    assert.equal(component.hashes, undefined, component.name);
  }
});
