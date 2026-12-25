// Run with: pnpm exec tsx --test packages/services/test/credentialBroker.test.ts
// specs/credential-broker.md, specs/encrypted-storage.md: the renderer's credential service can store
// and delete a broker secret but never read it, and cannot touch the Host's storage keys.
import assert from "node:assert/strict";
import test from "node:test";
import { createRendererCredentialService } from "../src/credential/credentialService.js";

test("broker secrets are write-only and storage keys are closed to the renderer", async () => {
  const stored = new Map<string, string>();
  const renderer = createRendererCredentialService({
    load: async (key) => stored.get(key) ?? null,
    save: async (key, value) => void stored.set(key, value),
    delete: async (key) => void stored.delete(key),
  });
  await renderer.save("broker:tracker", "secret-value");
  assert.equal(stored.get("broker:tracker"), "secret-value");
  await assert.rejects(renderer.load("broker:tracker"), /private to the command sandbox proxy/u);
  await renderer.delete("broker:tracker");
  assert.equal(stored.has("broker:tracker"), false);

  stored.set("storage:audit-signing-key", "key");
  await assert.rejects(renderer.load("storage:audit-signing-key"), /private to this Mac's Host/u);
  await assert.rejects(renderer.save("storage:transcript-key", "x"), /private to this Mac's Host/u);
  await assert.rejects(renderer.delete("storage:audit-signing-key"), /private to this Mac's Host/u);
  assert.equal(stored.get("storage:audit-signing-key"), "key");
});
