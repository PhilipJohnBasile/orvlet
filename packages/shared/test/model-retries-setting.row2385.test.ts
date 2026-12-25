import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveAiSdkModelRetryOptions } from "../../../apps/orvlet-cli/packages/adapters/src/model/retry-policy.js";
import { appSettingsSchema } from "../src/validationAppSettings.js";

test("the stored switch is read as a boolean and junk reads as retries on", () => {
  assert.equal(appSettingsSchema.parse({ modelRequestRetriesDisabled: true }).modelRequestRetriesDisabled, true);
  assert.equal(appSettingsSchema.parse({ modelRequestRetriesDisabled: "yes" }).modelRequestRetriesDisabled, undefined);
});

test("the env the Host sets for the switch gives one attempt, and unset keeps ten retries", () => {
  assert.equal(resolveAiSdkModelRetryOptions(undefined, { ORVLET_MODEL_RETRY_MAX_RETRIES: "0" }).maxAttempts, 1);
  assert.equal(resolveAiSdkModelRetryOptions(undefined, {}).maxAttempts, 11);
});
