// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineFlintCheckpointsRow2161.test.ts
// Row 2161: Settings shows the retained Flint prefill checkpoints (up to 64) and their memory cap, and changes the cap.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";

test("the checkpoint copy states the 64-checkpoint limit through the engine value and the memory accounting", () => {
  assert.match(enUS["settings.modelLibrary.flintCheckpointsDescription"]!, /up to \{max\} retained prefill checkpoints/u);
  assert.match(enUS["settings.modelLibrary.flintCheckpointsDescription"]!, /counted against the Engine's memory budget/u);
  assert.match(enUS["settings.modelLibrary.flintCheckpointsStatus"]!, /\{count\} of \{max\} checkpoints kept/u);
});

test("the row is desktop only, hidden without a Flint model, and sits in the cache card", async () => {
  const row = await readFile(new URL("../src/settings/model-library/EngineFlintCheckpointsRow.tsx", import.meta.url), "utf8");
  assert.match(row, /if \(!platform\?\.getOrvletFlintCheckpoints \|\| !status\) return null;/u);
  assert.match(row, /memoryCapBytes: Math\.round\(parsed \* GIB\)/u);
  const cards = await readFile(new URL("../src/settings/model-library/EngineCacheCards.tsx", import.meta.url), "utf8");
  assert.match(cards, /<EngineFlintCheckpointsRow \/>/u);
});
