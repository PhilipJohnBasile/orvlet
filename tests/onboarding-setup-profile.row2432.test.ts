// Run with: node --import tsx --test tests/onboarding-setup-profile.row2432.test.ts
// Row 2432: the first-install setup profile is a stored enum; chat only is the absent/default value.
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";

test("the setup profile stores exactly the two profiles and rejects anything else", () => {
  assert.equal(appSettingsSchema.parse({ orvletSetupProfile: "chat" }).orvletSetupProfile, "chat");
  assert.equal(appSettingsSchema.parse({ orvletSetupProfile: "chat-training" }).orvletSetupProfile, "chat-training");
  assert.equal(appSettingsSchema.parse({ orvletSetupProfile: "everything" }).orvletSetupProfile, undefined);
  assert.equal(appSettingsSchema.parse({}).orvletSetupProfile, undefined, "absent reads as chat only");
  assert.deepEqual(appSettingsPatchSchema.parse({ orvletSetupProfile: "chat-training" }), { orvletSetupProfile: "chat-training" });
  assert.equal(appSettingsPatchSchema.safeParse({ orvletSetupProfile: "nope" }).success, false);
});
