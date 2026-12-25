import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { appearanceBase, storeAppearancePreferences } from "../src/lib/appearancePreferences.js";

test("two quick appearance changes both survive: the second builds on the first, not on stale props", () => {
  const stale = normalizeAppearancePreferences({});
  const first = normalizeAppearancePreferences({ ...appearanceBase(stale), promptFont: "code" });
  storeAppearancePreferences(first);
  // The settings round trip has not returned yet: the component still holds the stale props.
  const second = normalizeAppearancePreferences({ ...appearanceBase(stale), terminalFont: "menlo" });
  assert.equal(second.promptFont, "code", "the first change is kept");
  assert.equal(second.terminalFont, "menlo");
});
