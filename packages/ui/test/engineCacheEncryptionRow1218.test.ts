// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineCacheEncryptionRow1218.test.ts
// specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold snapshots": Settings states the
// ordinary-memory limit, makes no active-memory shielding claim, and never handles the key.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";

const description = enUS["settings.modelLibrary.promptCacheEncryptionDescription"]!;

test("the setting says what is sealed, that nothing is written unencrypted, and that active caches are ordinary memory", () => {
  assert.equal(enUS["settings.modelLibrary.promptCacheEncryption"], "Encrypt saved prompt caches");
  assert.match(description, /AES-256-GCM/u);
  assert.match(description, /macOS Keychain/u);
  assert.match(description, /bound to its model, owner and cache partition/u);
  assert.match(description, /snapshots are never written unencrypted/u);
  assert.match(description, /While a model runs, its prompt cache is in ordinary memory and is not encrypted\./u);
  assert.match(description, /Named cache slots saved through the API are not encrypted\./u);
  assert.match(enUS["settings.modelLibrary.promptCachePersistenceDescription"]!, /unencrypted unless you also turn on Encrypt saved prompt caches/u);
});

test("no wording claims protected, encrypted or shielded memory, or protection from debuggers", () => {
  const copy = Object.entries(enUS)
    .filter(([id]) => id.startsWith("settings.modelLibrary.promptCacheEncryption"))
    .map(([, text]) => text)
    .join("\n");
  for (const claim of [/encrypted in memory/iu, /memory (?:is )?(?:protected|shielded|encrypted)/iu, /shield/iu, /debugger/iu, /secure enclave/iu, /tamper-?proof/iu]) {
    assert.doesNotMatch(copy, claim);
  }
});

test("the row is desktop only, reads a status and never receives the key", async () => {
  const source = await readFile(new URL("../src/settings/model-library/EngineCacheEncryptionRow.tsx", import.meta.url), "utf8");
  assert.match(source, /if \(!platform\?\.getOrvletPromptCacheEncryption\) return null;/u);
  assert.doesNotMatch(source, /sealedKey|base64Key|\.key\b/u);
  const cards = await readFile(new URL("../src/settings/model-library/EngineCacheCards.tsx", import.meta.url), "utf8");
  assert.match(cards, /<EngineCacheEncryptionRow \/>/u);
});
