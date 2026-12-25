// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineCachePersistenceExpiryRow2234.test.ts
// specs/orvlet-engine-cache-and-reasoning.md, "Cold snapshot expiry and backups": the Save prompt
// caches setting states the 14-day expiry at engine start and the exclusion from Time Machine and
// other backups.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";

const description = enUS["settings.modelLibrary.promptCachePersistenceDescription"]!;

test("the Save prompt caches setting states the 14-day expiry and the backup exclusion", () => {
  assert.match(description, /Snapshots unused for 14 days are deleted when the engine starts/u);
  assert.match(description, /snapshot folder is excluded from Time Machine and other backups/u);
});

test("the setting keeps its existing retention and opt-in wording", () => {
  assert.match(description, /Off by default/u);
  assert.match(description, /unencrypted unless you also turn on Encrypt saved prompt caches/u);
  assert.match(description, /Temporary chats are never saved/u);
});
