// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/transcript-notice-preferences.row3401.test.ts
// specs/council-cpu-cli-proof-and-owner-preflight.md (#3401): the four independent transcript
// notice toggles persist through appSettings, migrate from legacy combined toggles, and reject
// partial patches.
import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_TRANSCRIPT_NOTICE_PREFERENCES,
  normalizeTranscriptNoticePreferences,
  transcriptNoticePreferencesPatchSchema,
  transcriptNoticePreferencesSchema,
} from "../src/transcript-notice-preferences.js";
import { appSettingsPatchSchema, appSettingsSchema } from "../src/validationAppSettings.js";

test("#3401 transcript notice preferences default to all on and read field by field", () => {
  assert.deepEqual(normalizeTranscriptNoticePreferences(undefined), DEFAULT_TRANSCRIPT_NOTICE_PREFERENCES);
  assert.deepEqual(normalizeTranscriptNoticePreferences("nope"), DEFAULT_TRANSCRIPT_NOTICE_PREFERENCES);
  assert.deepEqual(
    normalizeTranscriptNoticePreferences({ cacheMisses: false, cacheWarming: "yes", compactionCosts: true }),
    { cacheMisses: false, cacheWarming: true, compactionCosts: true, reasoningDrops: true },
  );
  assert.deepEqual(transcriptNoticePreferencesSchema.parse({ reasoningDrops: false }), {
    cacheMisses: true,
    cacheWarming: true,
    compactionCosts: true,
    reasoningDrops: false,
  });
});

test("#3401 legacy combined toggles migrate and explicit four-way values win", () => {
  assert.deepEqual(normalizeTranscriptNoticePreferences({ showCacheNotices: false, showTranscriptNotices: true }), {
    cacheMisses: false,
    cacheWarming: false,
    compactionCosts: true,
    reasoningDrops: true,
  });
  assert.deepEqual(
    normalizeTranscriptNoticePreferences({ showCacheNotices: false, cacheMisses: true, showTranscriptNotices: false }),
    { cacheMisses: true, cacheWarming: false, compactionCosts: false, reasoningDrops: false },
  );
});

test("#3401 appSettings read and patch carry the complete four-boolean object", () => {
  const stored = appSettingsSchema.parse({
    transcriptNoticePreferences: { cacheMisses: false, cacheWarming: true, compactionCosts: false, reasoningDrops: true },
  });
  assert.deepEqual(stored.transcriptNoticePreferences, {
    cacheMisses: false,
    cacheWarming: true,
    compactionCosts: false,
    reasoningDrops: true,
  });
  assert.equal(appSettingsSchema.parse({}).transcriptNoticePreferences, undefined);

  const patch = appSettingsPatchSchema.parse({
    transcriptNoticePreferences: { cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: false },
  });
  assert.deepEqual(patch.transcriptNoticePreferences, {
    cacheMisses: false,
    cacheWarming: false,
    compactionCosts: false,
    reasoningDrops: false,
  });
  assert.equal(
    appSettingsPatchSchema.safeParse({ transcriptNoticePreferences: { cacheMisses: true } }).success,
    false,
    "partial patches are rejected",
  );
  assert.equal(
    transcriptNoticePreferencesPatchSchema.safeParse({
      cacheMisses: true,
      cacheWarming: true,
      compactionCosts: true,
      reasoningDrops: true,
      extra: true,
    }).success,
    false,
    "unknown keys are rejected",
  );
});
