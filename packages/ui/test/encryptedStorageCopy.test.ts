// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/encryptedStorageCopy.test.ts
// specs/encrypted-storage.md "Stays plaintext": the Encryption settings must not suggest that data
// stored outside the encrypted stores is encrypted. Model rooms (`rooms/v1/*.json`) and review
// comments (`review-comments/v1/*.json`) are written as plain JSON even with encryption on.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  ENCRYPTED_STORAGE_ENABLE_READABLE_NOTE,
  ENCRYPTED_STORAGE_READABLE_NOTE,
} from "../src/settings/encryptedStorageCopy.js";

test("the Encryption settings name the stores that stay unencrypted", async () => {
  for (const note of [ENCRYPTED_STORAGE_READABLE_NOTE, ENCRYPTED_STORAGE_ENABLE_READABLE_NOTE]) {
    assert.match(note, /model rooms/iu);
    assert.match(note, /review comments/iu);
    assert.match(note, /project memories/iu);
  }
  assert.match(ENCRYPTED_STORAGE_READABLE_NOTE, /task bundles and replays are not encrypted/u);
  const page = await readFile(new URL("../src/settings/EncryptedStorageSettings.tsx", import.meta.url), "utf8");
  assert.match(page, /\{ENCRYPTED_STORAGE_READABLE_NOTE\}/u);
  assert.match(page, /\{ENCRYPTED_STORAGE_ENABLE_READABLE_NOTE\}/u);
});
