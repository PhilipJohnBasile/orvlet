import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appSettingsPatchSchema } from "@orvlet/shared";
import { showsInContextEntries } from "../src/v4/uiLayoutModel.js";

describe("uiLayout", () => {
  it("P6-3: shows in-context entries for every stored value, including legacy classic", () => {
    for (const value of ["new", "classic", undefined, "other"]) assert.equal(showsInContextEntries(value), true);
  });
  it("still tolerates the legacy key in the patch", () => {
    assert.equal(appSettingsPatchSchema.safeParse({ uiLayout: "classic" }).success, true);
    assert.equal(appSettingsPatchSchema.safeParse({ uiLayout: "other" }).success, false);
  });
});
