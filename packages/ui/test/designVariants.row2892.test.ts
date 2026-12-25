import assert from "node:assert/strict";
import test from "node:test";
import {
  buildVariantMergeRequest,
  buildVariationsRequest,
  groupDesignVariants,
  parseDesignVariant,
  parseVariantPath,
} from "../src/design-canvas/designVariants.js";

test("a variant path names its base prototype and letter", () => {
  assert.deepEqual(parseVariantPath("design/prototype-1.variant-b.html"), { basePath: "design/prototype-1.html", letter: "b" });
  assert.equal(parseVariantPath("design/prototype-1.html"), null);
  assert.equal(parseVariantPath("design/x.variant-ab.html"), null);
  assert.equal(parseVariantPath("design/x.variant-a.md"), null);
});

test("the label and rationale come from the leading comment", () => {
  assert.deepEqual(parseDesignVariant('<!-- orvlet-variant: {"label":"B","rationale":"Dense grid,  serif type"} -->\n<html>'), { label: "B", rationale: "Dense grid, serif type" });
  assert.equal(parseDesignVariant("<html></html>"), null);
  assert.equal(parseDesignVariant("<!-- orvlet-variant: {oops} -->"), null);
  assert.equal(parseDesignVariant('<!-- orvlet-variant: {"rationale":"x"} -->'), null);
  assert.deepEqual(parseDesignVariant('<!-- orvlet-variant: {"label":"C"} -->'), { label: "C", rationale: "" });
});

test("variants group under an existing base; an orphan variant stays a prototype", () => {
  const entries = [
    { path: "design/a.html" },
    { path: "design/a.variant-c.html" },
    { path: "design/a.variant-a.html" },
    { path: "design/b.variant-a.html" },
  ];
  const { bases, variants } = groupDesignVariants(entries);
  assert.deepEqual(bases.map((entry) => entry.path), ["design/a.html", "design/b.variant-a.html"]);
  assert.deepEqual(variants.get("design/a.html")?.map((entry) => entry.path), ["design/a.variant-a.html", "design/a.variant-c.html"]);
  assert.equal(variants.has("design/b.html"), false);
});

test("the requests name the files", () => {
  const ask = buildVariationsRequest("design/prototype-1.html");
  for (const name of ["prototype-1.variant-a.html", "prototype-1.variant-b.html", "prototype-1.variant-c.html", "orvlet-variant:", "layout, type pairing, colour mood"]) assert.ok(ask.includes(name), name);
  const merge = buildVariantMergeRequest("design/p.html", "design/p.variant-b.html", " the header ");
  assert.ok(merge.includes("design/p.variant-b.html") && merge.includes("the header from"));
});
