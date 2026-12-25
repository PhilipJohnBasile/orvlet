// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/transcriptNoticePreferences.row3401.test.tsx
// specs/council-cpu-cli-proof-and-owner-preflight.md (#3401): the four transcript-notice switches
// render from stored preferences and each change writes the complete four-boolean object.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { TranscriptNoticePreferences } from "@orvlet/shared/transcript-notice-preferences";

const settingsValue: { transcriptNoticePreferences?: TranscriptNoticePreferences } = {
  transcriptNoticePreferences: {
    cacheMisses: false,
    cacheWarming: true,
    compactionCosts: true,
    reasoningDrops: true,
  },
};
const updates: Array<{ transcriptNoticePreferences?: TranscriptNoticePreferences }> = [];

mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    ...await import("../src/hooks/useSettingService.js"),
    useSettings: () => ({
      settings: settingsValue,
      update: async (patch: { transcriptNoticePreferences?: TranscriptNoticePreferences }) => {
        updates.push(patch);
        if (patch.transcriptNoticePreferences) settingsValue.transcriptNoticePreferences = patch.transcriptNoticePreferences;
      },
    }),
  },
});

const { TranscriptNoticePreferencesGroup } = await import("../src/settings/TranscriptNoticePreferencesGroup.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const switches = () => Array.from(testDom.window.document.querySelectorAll<HTMLElement>('[role="switch"]'));

test("renders the four switches from stored preferences", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () => { root.render(<OrvletIntlProvider><TranscriptNoticePreferencesGroup /></OrvletIntlProvider>); });
  await pause();
  assert.match(testDom.window.document.body.textContent ?? "", /Transcript notices/u);
  assert.deepEqual(
    switches().map((el) => el.getAttribute("aria-checked")),
    ["false", "true", "true", "true"],
  );
  assert.match(testDom.window.document.body.textContent ?? "", /Cache misses/u);
  assert.match(testDom.window.document.body.textContent ?? "", /Reasoning drops/u);
  await act(async () => { root.unmount(); });
});

test("toggling one switch writes the complete four-boolean object", async () => {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () => { root.render(<OrvletIntlProvider><TranscriptNoticePreferencesGroup /></OrvletIntlProvider>); });
  await pause();
  await act(async () => { switches()[0]!.click(); });
  await pause();
  assert.deepEqual(updates.at(-1)?.transcriptNoticePreferences, {
    cacheMisses: true,
    cacheWarming: true,
    compactionCosts: true,
    reasoningDrops: true,
  });
  await act(async () => { root.unmount(); });
});
