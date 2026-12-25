// Row 3150 race: prompt font, terminal font and smoothing changed back to back must all survive (council round 2).
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeAppearancePreferences, type AppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { resetAppearanceWritesForTest, writeAppearancePatch } from "../src/settings/appearanceWrites.js";

function harness() {
  const persisted: AppearancePreferences[] = [];
  const applied: AppearancePreferences[] = [];
  const errors: unknown[] = [];
  return {
    persisted,
    applied,
    errors,
    hooks: {
      apply: (stored: AppearancePreferences) => { applied.push(stored); },
      persist: async (stored: AppearancePreferences) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        persisted.push(stored);
      },
      onError: (error: unknown) => { errors.push(error); },
    },
  };
}

test("three quick changes from one stale render keep every field (the row 3150 loss)", async () => {
  resetAppearanceWritesForTest();
  const stale = normalizeAppearancePreferences({});
  const h = harness();
  const writes = [
    writeAppearancePatch(stale, { promptFont: "code" }, h.hooks),
    writeAppearancePatch(stale, { terminalFont: "menlo" }, h.hooks),
    writeAppearancePatch(stale, { fontSmoothing: "antialiased" }, h.hooks),
  ];
  await Promise.all(writes);
  assert.equal(h.persisted.length, 3);
  const last = h.persisted.at(-1)!;
  assert.equal(last.promptFont, "code");
  assert.equal(last.terminalFont, "menlo");
  assert.equal(last.fontSmoothing, "antialiased");
  // Each write already carries the earlier ones, and they are persisted in the order they were made.
  assert.equal(h.persisted[0]!.promptFont, "code");
  assert.equal(h.persisted[1]!.promptFont, "code");
  assert.equal(h.persisted[1]!.terminalFont, "menlo");
  // The device-local apply is immediate and also sees the merged value.
  assert.equal(h.applied.at(-1)!.promptFont, "code");
});

test("once the queue drains, the next change starts from what the page renders", async () => {
  resetAppearanceWritesForTest();
  const h = harness();
  await writeAppearancePatch(normalizeAppearancePreferences({}), { promptFont: "code" }, h.hooks);
  // A later render shows the saved value being reset elsewhere; the new patch must not resurrect the old in-flight value.
  const rendered = normalizeAppearancePreferences({ terminalFont: "menlo" });
  await writeAppearancePatch(rendered, { fontSmoothing: "antialiased" }, h.hooks);
  const last = h.persisted.at(-1)!;
  assert.equal(last.promptFont, undefined);
  assert.equal(last.terminalFont, "menlo");
  assert.equal(last.fontSmoothing, "antialiased");
});

test("a failed save is reported and does not block the writes behind it", async () => {
  resetAppearanceWritesForTest();
  const h = harness();
  let calls = 0;
  const hooks = { ...h.hooks, persist: async (stored: AppearancePreferences) => { calls += 1; if (calls === 1) throw new Error("disk full"); h.persisted.push(stored); } };
  const base = normalizeAppearancePreferences({});
  await Promise.all([writeAppearancePatch(base, { promptFont: "code" }, hooks), writeAppearancePatch(base, { terminalFont: "menlo" }, hooks)]);
  assert.equal(h.errors.length, 1);
  assert.equal(h.persisted.at(-1)!.terminalFont, "menlo");
});

test("explicit undefined clears autoSeasonalThemes, slotThemes, and stale publishedThemeId", async () => {
  resetAppearanceWritesForTest();
  const h = harness();
  const base = normalizeAppearancePreferences({
    colorTheme: "clean",
    autoSeasonalThemes: true,
    slotThemes: { "light-default": "paper" },
    publishedThemeId: "agent-midnight",
  });
  await Promise.all([
    writeAppearancePatch(base, { autoSeasonalThemes: undefined }, h.hooks),
    writeAppearancePatch(base, { slotThemes: undefined }, h.hooks),
    writeAppearancePatch(base, { colorTheme: "graphite", publishedThemeId: undefined }, h.hooks),
  ]);
  const last = h.persisted.at(-1)!;
  assert.equal(last.autoSeasonalThemes, undefined);
  assert.equal(last.slotThemes, undefined);
  assert.equal(last.colorTheme, "graphite");
  assert.equal(last.publishedThemeId, undefined);
});
