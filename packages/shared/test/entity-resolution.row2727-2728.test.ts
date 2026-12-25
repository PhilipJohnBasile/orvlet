// Run with: pnpm exec tsx --test packages/shared/test/entity-resolution.row2727-2728.test.ts
// Rows 2727 (fail-closed "cannot certify") and 2728 (resolution ladder that refuses unsafe fuzzy matches),
// with a battery modelled on the owner's earlier project's findings: a name that extends a stricter record, and a
// generic word that matches a restricted item, must resolve to the right record or to nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { certifyItems, resolveEntity, type ResolvableRecord } from "../src/entity-resolution.js";

const FORM = new Set(["kit", "kits", "pack", "set", "bundle", "the", "of", "natural", "synthetic"]);
const MODIFIERS = new Set(["mini", "micro", "mega", "iso", "alpha", "beta", "coat", "plate", "heavy", "turbo"]);
const options = { formWords: FORM, modifierWords: MODIFIERS };
const RECORDS: ResolvableRecord[] = [
  { id: "widget", name: "Widget", identifiers: ["100-01-1"] },
  { id: "mini-widget", name: "Mini widget", identifiers: ["100-02-2"] },
  { id: "bolt-alpha", name: "Bolt alpha" },
  { id: "bolt-steel", name: "Bolt steel" },
  { id: "nut-steels", name: "Nut steels" },
  { id: "gadget", name: "Gadget kits", aliases: ["Gizmo"] },
  { id: "hex", name: "Hex bracket 3-ring assembly", aliases: ["Doohickey"], identifiers: ["100-03-3"] },
  { id: "sprocket", name: "Sprocket" },
  { id: "lever", name: "Lever" },
];

const ids = (query: string, identifier?: string) => {
  const result = resolveEntity(query, RECORDS, options, identifier);
  return result.status === "identified" ? result.record.id : result.reason;
};

test("battery: 24 names resolve to the right record or to nothing", () => {
  const cases: Array<[string, string, string?]> = [
    // exact, case and punctuation
    ["Widget", "widget"], ["WIDGET", "widget"], ["  widget. ", "widget"], ["Mini Widget", "mini-widget"],
    ["mini-widget", "mini-widget"],
    // core name: form words stripped
    ["Gadget", "gadget"], ["gadget set", "gadget"], ["the gadget kit", "gadget"],
    // aliases and identifiers
    ["Doohickey", "hex"], ["hex bracket 3 ring assembly", "hex"], ["Gizmo", "gadget"],
    ["unknown trade name", "hex", "100-03-3"],
    // a name that merely extends a stricter record is a different substance
    ["mini widget absolute", "mini-widget"],
    ["mega widget", "unknown"], ["iso widget", "unknown"], ["micro sprocket", "unknown"],
    // a generic word must not match a more specific (restricted) record
    ["bolt", "unknown"], ["nut", "unknown"], ["steel", "unknown"],
    // typos, gibberish and empties are never identified
    ["widgt", "unknown"], ["qwertyuiop", "unknown"], ["", "empty"], ["   ", "empty"],
  ];
  assert.ok(cases.length >= 20);
  for (const [query, expected, identifier] of cases) assert.equal(ids(query, identifier), expected, `${JSON.stringify(query)}`);
});

test("the guarded token step trusts a safe extension but not a modifier", () => {
  // "sprocket pack mix" adds only a non-modifier word the record lacks: the record is not more specific than the query.
  assert.equal(ids("sprocket mix"), "sprocket");
  assert.equal(ids("alpha sprocket"), "unknown", "alpha changes identity");
  // "lever plate" adds a modifier the record lacks
  assert.equal(ids("lever plate"), "unknown");
});

test("two records matching at the same step are ambiguous, not guessed", () => {
  const twins: ResolvableRecord[] = [
    { id: "a", name: "Cedar wood", aliases: ["Cedarwood"] },
    { id: "b", name: "Cedar leaf", aliases: ["Cedarwood"] },
  ];
  const result = resolveEntity("cedarwood", twins);
  assert.deepEqual(result, { status: "cannot_certify", reason: "ambiguous", candidates: ["a", "b"] });
});

test("an identifier is used only after every name step fails", () => {
  assert.equal(ids("widget", "100-02-2"), "widget", "the name wins over a conflicting identifier");
  assert.equal(ids("mystery", "100-02-2"), "mini-widget");
  assert.equal(ids("mystery", "000-00-0"), "unknown");
});

test("a check certifies only when every item is identified; an unidentified item is named and never passes", () => {
  const ok = certifyItems([{ name: "Widget" }, { name: "gadget set" }], RECORDS, options);
  assert.equal(ok.status, "certified");
  assert.deepEqual(ok.cannotCertify, []);
  const mixed = certifyItems([{ name: "Widget" }, { name: "widgt" }, { name: "qwertyuiop" }, { name: "mega widget" }], RECORDS, options);
  assert.equal(mixed.status, "cannot_certify");
  assert.deepEqual(mixed.cannotCertify, ["widgt", "qwertyuiop", "mega widget"], "misspelled, gibberish and novel names are named");
  assert.equal(mixed.items[0]!.resolution.status, "identified", "an identified item stays identified");
  assert.equal(certifyItems([], RECORDS, options).status, "cannot_certify", "nothing to check is not a pass");
});
