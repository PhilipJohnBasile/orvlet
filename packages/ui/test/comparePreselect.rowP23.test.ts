import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { encodeCustomModelValue } from "../src/lib/orvletCustomModelValue.js";
import { comparisonModelIdFromPickerValue, consumePendingComparePreselect, setPendingComparePreselect } from "../src/lib/comparePreselect.js";

test("a picker value becomes the comparison's providerId/modelId", () => {
  assert.equal(comparisonModelIdFromPickerValue(encodeCustomModelValue("fixture", "fixture-model")), "fixture/fixture-model");
  assert.equal(comparisonModelIdFromPickerValue(""), null);
});

test("the hand-over is one-time", () => {
  setPendingComparePreselect("p/m");
  assert.equal(consumePendingComparePreselect(), "p/m");
  assert.equal(consumePendingComparePreselect(), null);
});
