import assert from "node:assert/strict";
import test from "node:test";
import { DESIGN_VARIANT_PICK_OFF_SCRIPT, DESIGN_VARIANT_PICK_SCRIPT, parseDesignVariantPick } from "../src/design-canvas/designVariantPick.js";

test("a pick message yields the element id", () => {
  assert.equal(parseDesignVariantPick('__orvlet_variant_pick:{"id":"masthead"}'), "masthead");
});

test("other console messages and bad payloads are ignored", () => {
  assert.equal(parseDesignVariantPick("hello"), null);
  assert.equal(parseDesignVariantPick("__orvlet_design_pin:{\"id\":\"x\"}"), null);
  assert.equal(parseDesignVariantPick("__orvlet_variant_pick:{oops"), null);
  assert.equal(parseDesignVariantPick('__orvlet_variant_pick:{"id":""}'), null);
  assert.equal(parseDesignVariantPick('__orvlet_variant_pick:{"id":5}'), null);
  assert.equal(parseDesignVariantPick(`__orvlet_variant_pick:{"id":"${"a".repeat(257)}"}`), null);
});

test("the guest script is idempotent, reports only ids and can be turned off", () => {
  assert.match(DESIGN_VARIANT_PICK_SCRIPT, /if \(window\.__orvletVariantPick\) return/u);
  assert.match(DESIGN_VARIANT_PICK_SCRIPT, /console\.log/u);
  assert.doesNotMatch(DESIGN_VARIANT_PICK_SCRIPT, /fetch|XMLHttpRequest|localStorage/u);
  assert.match(DESIGN_VARIANT_PICK_OFF_SCRIPT, /\.off\(\)/u);
});
