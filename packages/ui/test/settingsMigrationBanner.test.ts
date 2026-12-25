import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { shouldShowSettingsMigrationBanner } from "../src/v4/settingsMigrationBannerModel.js";

describe("shouldShowSettingsMigrationBanner", () => {
  it("shows once for an existing profile", () => {
    assert.equal(shouldShowSettingsMigrationBanner({ firstRunHandled: true, dismissed: undefined }), true);
  });
  it("hides for a fresh profile", () => {
    assert.equal(shouldShowSettingsMigrationBanner({ firstRunHandled: undefined, dismissed: undefined }), false);
    assert.equal(shouldShowSettingsMigrationBanner({ firstRunHandled: false, dismissed: undefined }), false);
  });
  it("hides after dismissal", () => {
    assert.equal(shouldShowSettingsMigrationBanner({ firstRunHandled: true, dismissed: true }), false);
  });
});
