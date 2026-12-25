// Row 2588 (specs/privacy-filter.md, "Regional presets"): each region's identifier formats are
// detected with their checksums, every preset's own sample is masked, and look-alike code is not.
import assert from "node:assert/strict";
import test from "node:test";
import { detectPrivacyFilterSpans } from "../src/privacy-filter/detectors.ts";
import { PrivacyRedactionMap } from "../src/privacy-filter/redaction-map.ts";
import {
  PRIVACY_FILTER_REGION_PRESETS,
  privacyFilterRegionCategories,
  privacyFilterRegionPreview,
} from "../src/privacy-filter/regions.ts";

const categoriesOf = (text: string, categories: readonly string[]) =>
  detectPrivacyFilterSpans(text, { categories: categories as never }).map((span) => span.category);

test("every preset masks each of its samples and names what it masks", () => {
  for (const preset of PRIVACY_FILTER_REGION_PRESETS) {
    for (const sample of preset.samples) {
      const masked = new PrivacyRedactionMap().mask(sample, { categories: preset.categories });
      assert.notEqual(masked.text, sample, `${preset.id}: ${sample} was not masked`);
      assert.equal(masked.placeholders.length >= 1, true);
    }
    const preview = privacyFilterRegionPreview(preset.id);
    assert.equal(preview.masks.length, preset.categories.length);
    assert.equal(preview.samples.every((sample) => sample.after !== sample.before), true);
  }
});

test("regional formats: valid numbers are detected with their own placeholder", () => {
  const cases: { text: string; category: string }[] = [
    { text: "NI AB 12 34 56 C", category: "uk_nino" },
    { text: "NHS 943 476 5919", category: "uk_nhs" },
    { text: "SIN 046 454 286", category: "ca_sin" },
    { text: "TFN 123 456 782", category: "au_tfn" },
    { text: "Aadhaar 2345 6789 0125", category: "in_aadhaar" },
    { text: "PAN ABCPD1234E", category: "in_pan" },
    { text: "CPF 529.982.247-25", category: "br_cpf" },
    { text: "My number 1234 5678 9018", category: "jp_mynumber" },
  ];
  for (const item of cases) {
    assert.deepEqual(categoriesOf(item.text, [item.category]), [item.category], item.text);
    const masked = new PrivacyRedactionMap().mask(item.text, { categories: [item.category] as never });
    assert.match(masked.text, new RegExp(`\\[${item.category.toUpperCase()}_1\\]`), item.text);
  }
});

test("look-alikes: wrong check digits, bare runs and source identifiers are not masked", () => {
  const negatives = [
    "commit 123456789",
    "build 1234567890123",
    "order #52998224725",
    "version 1.2.3.4",
    "PORT=8080",
    "id 234567890123",
    "NI AB 12 34 56 E",
    "NHS 943 476 5918",
    "SIN 046 454 287",
    "TFN 123 456 783",
    "Aadhaar 2345 6789 0126",
    "PAN ABCXD1234E",
    "CPF 529.982.247-26",
    "My number 1234 5678 9019",
  ];
  for (const text of negatives) {
    assert.deepEqual(
      detectPrivacyFilterSpans(text).map((span) => span.value),
      [],
      text,
    );
  }
});

test("a bare run of digits needs its label; the same digits with a label are masked", () => {
  assert.deepEqual(categoriesOf("SIN 046454286", ["ca_sin"]), ["ca_sin"]);
  assert.deepEqual(categoriesOf("046454286", ["ca_sin"]), []);
  assert.deepEqual(categoriesOf("NHS number 9434765919", ["uk_nhs"]), ["uk_nhs"]);
  assert.deepEqual(categoriesOf("9434765919", ["uk_nhs"]), []);
});

test("a region preset is the union of its groups, in the fixed order, without duplicates", () => {
  const categories = privacyFilterRegionCategories(["uk", "ca", "uk"]);
  assert.equal(categories.includes("uk_nino"), true);
  assert.equal(categories.includes("uk_nhs"), true);
  assert.equal(categories.includes("ca_sin"), true);
  assert.equal(categories.includes("secret"), true);
  assert.equal(new Set(categories).size, categories.length);
  assert.deepEqual(privacyFilterRegionCategories([]), []);
  assert.deepEqual(privacyFilterRegionCategories(["not-a-region"]), []);
});
