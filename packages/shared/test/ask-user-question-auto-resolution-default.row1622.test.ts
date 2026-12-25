// Run with: pnpm exec tsx --test packages/shared/test/ask-user-question-auto-resolution-default.row1622.test.ts
// Row 1622 (owner decision 2026-10-20; specs/non-blocking-questions.md, specs/settings-structure.md):
// "Continue without my answer after 5 minutes" is on unless the user explicitly turned it off.
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema, resolveAskUserQuestionAutoResolutionEnabled } from "../src/index.js";

test("an unset value resolves on; only an explicit false resolves off", () => {
  assert.equal(resolveAskUserQuestionAutoResolutionEnabled(undefined), true);
  assert.equal(resolveAskUserQuestionAutoResolutionEnabled(null), true);
  assert.equal(resolveAskUserQuestionAutoResolutionEnabled(true), true);
  assert.equal(resolveAskUserQuestionAutoResolutionEnabled(false), false);
});

test("the settings schema defaults on and keeps a stored choice", () => {
  assert.equal(appSettingsSchema.parse({}).askUserQuestionAutoResolutionEnabled, true);
  assert.equal(
    appSettingsSchema.parse({ askUserQuestionAutoResolutionEnabled: false }).askUserQuestionAutoResolutionEnabled,
    false,
  );
  assert.equal(
    appSettingsSchema.parse({ askUserQuestionAutoResolutionEnabled: true }).askUserQuestionAutoResolutionEnabled,
    true,
  );
});
